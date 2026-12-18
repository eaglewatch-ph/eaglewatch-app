// lib/soundoff/locked-write.ts
//
// Guard sound-off writes that commit under the per-guard lock (#2355). The app JUDGES (the rights, the period lock, the neighbour /
// served checks: the rules of edit-lock.ts and staff-write-access.ts stay in TypeScript); the database COMMITS under
// pg_advisory_xact_lock('guard_soundoff_guard:' || guard_id) after re-reading everything the judgment read:
//   trash_guard_soundoff_locked / edit_guard_soundoff_locked / restore_guard_soundoff_locked (service role only).
// Each RPC gets the snapshot the app judged (`p_rows` = the guard's start/end window, `p_cells` / `p_dates` = the DTR cells judged,
// `p_expected_row` = the target as read) and answers { status } — ok | gone | conflict | period_closed | unknown | refused. A
// `conflict` means the guard's rows changed between the judgment and the lock: the caller judges again from fresh reads, ONCE; a
// second conflict is `busy` (retry text). A lock timeout (55P03) or a deadlock (40P01) is `busy` too: nothing was written.
//
// Server-side only (takes a service-role client).
import { isOneDayOffViolation } from '@/lib/soundoff/day-off-rule'
import { isOneStoreViolation } from '@/lib/soundoff/one-store-per-day'
import {
  loadGuardStartEndRows, lockStateForOperation, parseMicros, anchorFromSnapshot, simulateRows, editCellsFromRows,
  loadDtrCellCells, reanchoredCells, dedupeCells, type Anchor, type LockCell, type StartEndRow,
} from '@/lib/soundoff/edit-lock'
import {
  soundoffWriteRight, actionWriteDeps, type WriteIdentity, type WriteRow,
} from '@/lib/soundoff/staff-write-access'
import { neighboursStillServed, deleteRefusalReason } from '@/lib/soundoff/delete-passes'
import { withDeadlockRetry } from '@/lib/dar/db-error'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any

export const WRITE_ROW_COLUMNS = 'id, guard_id, type, detachment_id, submitted_at, submitted_by, filed_on_behalf, shift, hours_rendered'

/** Fixed retry copy for a busy guard (a lock timeout, a deadlock, or two conflicting snapshots in a row). */
export const LOCKED_WRITE_BUSY = "Another change to this guard's sound-offs was in progress. Try again in a moment."

/** An edit form whose shift / hours no longer match the row: another correction landed since it loaded. Retrying the same form cannot help. */
export const LOCKED_WRITE_STALE_FORM = 'This sound-off was changed by someone else since you opened it. Reload the page and make your edit again.'

export type LiveRow = WriteRow & { id: string; shift?: string | null; hours_rendered?: number | null }

/** The values an edit form showed when it loaded (R6-B2, R7-B3): the edit is refused when the row no longer has them. The store and type are
 *  compared when the form sends them (the direct edit form controls both; the reason form only shift / hours). */
export type LoadedValues = { shift: string | null; hours: number | null; detachmentId?: string | null; type?: string }

/** True when the row still holds what the form loaded. A form-facing edit with NO baseline is stale (R7-B2): nothing to compare
 *  against means a write could silently overwrite a correction that landed meanwhile. */
export const stillAsLoaded = (row: LiveRow, loaded: LoadedValues | null | undefined): boolean =>
  !!loaded
  && (row.shift ?? null) === loaded.shift && (row.hours_rendered ?? null) === loaded.hours
  && (loaded.detachmentId === undefined || (row.detachment_id ?? null) === loaded.detachmentId)
  && (loaded.type === undefined || row.type === loaded.type)

// ---- RPC plumbing -----------------------------------------------------------------------------------------------------------------

export const expectedRowArg = (row: WriteRow) => ({
  guard_id: row.guard_id,
  type: row.type,
  detachment_id: row.detachment_id,
  submitted_at: row.submitted_at,
  submitted_by: row.submitted_by,
  filed_on_behalf: row.filed_on_behalf ?? null,
})
export const rowsArg = (rows: readonly StartEndRow[]) =>
  rows.map((r) => ({ id: r.id, type: r.type, submitted_at: r.submitted_at, detachment_id: r.detachment_id }))
export const cellsArg = (cells: readonly LockCell[]) =>
  cells.map((c) => ({ detachment_id: c.detachmentId, work_date: c.workDate }))

export type RpcOutcome =
  | { kind: 'status'; status: string; data?: Record<string, unknown> }
  | { kind: 'busy' }
  | { kind: 'error'; error: unknown }

/** One locked RPC. A 40P01 (deadlock) is repeated up to 3 tries in all (the transaction rolled back whole, and the snapshot the RPC pins
 *  makes a repeat safe). A 55P03 (lock_timeout) or a 40P01 that survives abort the transaction before anything is written: `busy`, a skippable
 *  outcome, never a failure. Any other error (or a transport throw) is returned raw for the caller to map (the one-day-off unique
 *  violation of an edit / restore, a settled-period refusal, ...). */
export async function callLockedRpc(admin: AnyClient, fn: string, args: Record<string, unknown>): Promise<RpcOutcome> {
  try {
    const { data, error } = await withDeadlockRetry(async () => await admin.rpc(fn, args), { label: `soundoff-locked:${fn}`, deadlockOnly: true })
    if (error) {
      const code = (error as { code?: unknown }).code
      return code === '55P03' || code === '40P01' ? { kind: 'busy' } : { kind: 'error', error }
    }
    const status = (data as { status?: unknown } | null)?.status
    return typeof status === 'string' ? { kind: 'status', status, data: (data ?? undefined) as Record<string, unknown> | undefined } : { kind: 'error', error: { message: 'unexpected rpc answer' } }
  } catch (e) {
    return { kind: 'error', error: e }
  }
}

/** Runs `attempt` (a full re-judgment from fresh reads); a `conflict` answer runs it once more, a second one is `onBusy`. */
export async function retryOnConflict<T extends { status: string }>(
  attempt: (n: number) => Promise<T>,
  onBusy: T,
): Promise<T> {
  for (let n = 0; n < 2; n++) {
    const r = await attempt(n)
    if (r.status !== 'conflict') return r
  }
  return onBusy
}

/** The target's live row by id through the service role. `gone` = no live row; `error` = the read failed. */
export async function readLiveRow(admin: AnyClient, id: string): Promise<{ kind: 'row'; row: LiveRow } | { kind: 'gone' } | { kind: 'error' }> {
  try {
    const { data, error } = await admin.from('guard_soundoffs').select(WRITE_ROW_COLUMNS).eq('id', id).is('deleted_at', null).maybeSingle()
    if (error) return { kind: 'error' }
    return data ? { kind: 'row', row: data as LiveRow } : { kind: 'gone' }
  } catch {
    return { kind: 'error' }
  }
}

// ---- Trash ------------------------------------------------------------------------------------------------------------------------

export type RefuseReason =
  | 'no-right' | 'other-site' | 'locked' | 'lock-unknown' | 'not-served' | 'served-unavailable' | 'gone' | 'busy'
  /** #3342: an End can no longer be deleted by its guard (end_locked) or on one's own record (own_record_locked); a Start with an End after it can't be deleted by the guard / owner (start-has-end); a pending report must be decided first (report-pending). */
  | 'end-locked' | 'start-has-end' | 'report-pending'

export type TrashOutcome =
  | { kind: 'moved' }
  | { kind: 'refused'; reason: RefuseReason }
  /** An RPC / transport error: `moved` is what the ambiguity re-read found (deleted_at + deleted_by = the actor). */
  | { kind: 'failed'; moved: boolean | 'unknown' }

const refused = (reason: RefuseReason): TrashOutcome => ({ kind: 'refused', reason })

/** After an RPC error that may or may not have committed: did THIS actor's delete land? */
export async function wasMovedByActor(admin: AnyClient, id: string, actorId: string): Promise<boolean | 'unknown'> {
  try {
    const { data, error } = await admin.from('guard_soundoffs').select('deleted_at, deleted_by').eq('id', id).maybeSingle()
    if (error) return 'unknown'
    if (!data) return false
    const r = data as { deleted_at: string | null; deleted_by: string | null }
    return r.deleted_at !== null && r.deleted_by === actorId
  } catch {
    return 'unknown'
  }
}

type TrashArgs = {
  supabase: AnyClient
  admin: AnyClient
  identity: WriteIdentity
  /** The target as the caller read it (service role, live). A retry re-reads it. */
  row: LiveRow
  /** Runs once, when the caller's right turns out to be 'own-site' (the staff gates of the History delete). It may throw / redirect. */
  authorize?: (right: 'own-site') => Promise<void>
  /** The actor role label and client hints of the soft_delete audit row the RPC writes in its own transaction (R1-B9); the caller resolves them once per request. */
  audit?: TrashAuditHint
}

export type TrashAuditHint = { role: string | null; ip: string | null; userAgent: string | null }

/**
 * Judge ONE delete from a single neighbourhood read, then commit it under the guard's lock.
 * The neighbourhood is loaded ONCE and feeds the right (own-site), the lock cells and the neighbour check, so the snapshot the RPC
 * pins is exactly what was judged. Order, as the History deletes always had it: right (a refusal explains itself via
 * deleteRefusalReason) -> period lock (every non-admin) -> neighbour / served check (everyone) -> RPC.
 */
export async function trashGuardSoundoffLocked(args: TrashArgs): Promise<TrashOutcome> {
  const { admin, identity } = args
  let authorized = false
  const attempt = async (current: LiveRow): Promise<TrashOutcome | 'conflict'> => {
    const rows = await loadGuardStartEndRows(admin, current.guard_id, current.submitted_at)
    const deps = actionWriteDeps(args.supabase, admin, { preloaded: rows })
    const right = await soundoffWriteRight(identity, current, deps, 'delete')
    if (!right) {
      const why = await deleteRefusalReason(identity, current, deps)
      return refused(why === 'other-site' ? 'other-site' : why === 'unknown' ? 'lock-unknown' : 'no-right')
    }
    if (right === 'cover') return refused('no-right')
    if (right === 'own-site' && !authorized) {
      authorized = true
      await args.authorize?.('own-site')
    }

    // Period lock for every non-admin: every cell the delete re-derives, judged on the snapshot. An admin judges no lock, so the
    // DTR pin has nothing to compare (no cells, no dates); the neighbourhood pin below still applies to everyone.
    let cells: LockCell[] = []
    let dates: string[] = []
    if (right !== 'admin') {
      const anchor = await deps.anchorOf(current)
      const judged = anchor ? await deps.deleteJudgement(current, anchor) : null
      const state = await lockStateForOperation(admin, judged && judged.cells)
      if (state === 'closed') return refused('locked')
      if (state !== 'open' || !judged) return refused('lock-unknown')
      cells = judged.cells
      dates = judged.dates
    }
    // T-1951: the delete re-anchors the guard's later Ends; none may land on a day its store was closed (admins too: this is not a lock).
    const around = await neighboursStillServed(args.supabase, current, 'delete', rows)
    if (around === 'unreadable') return refused('served-unavailable')
    if (around === 'not-served') return refused('not-served')
    if (!rows) return refused('served-unavailable')

    const out = await callLockedRpc(admin, 'trash_guard_soundoff_locked', {
      p_actor_role: args.audit?.role ?? null,
      p_ip: args.audit?.ip ?? null,
      p_user_agent: args.audit?.userAgent ?? null,
      p_actor: identity.userId,
      p_id: current.id,
      p_right: right,
      p_expected_row: expectedRowArg(current),
      p_rows: rowsArg(rows),
      p_cells: cellsArg(cells),
      p_dates: dates,
    })
    if (out.kind === 'busy') return refused('busy')
    if (out.kind === 'error') return { kind: 'failed', moved: await wasMovedByActor(admin, current.id, identity.userId) }
    switch (out.status) {
      case 'ok': return { kind: 'moved' }
      case 'gone': return refused('gone')
      case 'conflict': return 'conflict'
      case 'period_closed': return refused('locked')
      case 'unknown': return refused('lock-unknown')
      case 'refused': return refused('no-right')
      case 'end_locked': case 'own_record_locked': return refused('end-locked')
      case 'start_has_end': return refused('start-has-end')
      case 'end_report_pending': return refused('report-pending')
      default: return { kind: 'failed', moved: await wasMovedByActor(admin, current.id, identity.userId) }
    }
  }

  let current = args.row
  for (let n = 0; n < 2; n++) {
    if (n > 0) {
      // The guard's rows moved under the judgment: read the target again and judge from scratch.
      const fresh = await readLiveRow(admin, args.row.id)
      if (fresh.kind === 'gone') return refused('gone')
      if (fresh.kind === 'error') return refused('busy')
      current = fresh.row
    }
    const r = await attempt(current)
    if (r !== 'conflict') return r
  }
  return refused('busy')
}

// ---- Bulk pass --------------------------------------------------------------------------------------------------------------------

export type SkippedBy = {
  noRight: number; otherSite: number; locked: number; notServed: number; unknown: number; gone: number; busy: number
  /** #3342: skipped because a pending duty extension / undertime report must be decided first. */
  reportPending: number
}
export const emptySkippedBy = (): SkippedBy => ({ noRight: 0, otherSite: 0, locked: 0, notServed: 0, unknown: 0, gone: 0, busy: 0, reportPending: 0 })

export const skipKeyOf = (reason: RefuseReason): keyof SkippedBy => {
  switch (reason) {
    case 'no-right': case 'end-locked': case 'start-has-end': return 'noRight'
    case 'report-pending': return 'reportPending'
    case 'other-site': return 'otherSite'
    case 'locked': return 'locked'
    case 'not-served': return 'notServed'
    case 'gone': return 'gone'
    case 'busy': return 'busy'
    default: return 'unknown' // lock-unknown, served-unavailable
  }
}

export const BULK_TIME_BUDGET_MS = 40_000
export const BULK_GUARD_CONCURRENCY = 4

export type PassResult = {
  movedIds: string[]
  skippedBy: SkippedBy
  /** Rows never started: the time budget ran out, or the pass stopped on a failure. */
  notProcessed: number
  /** An RPC / transport failure stopped the pass. */
  failed: boolean
  /** Rows whose move could not be settled even after the re-read (neither audited as moved nor counted as skipped). */
  uncertainIds: string[]
}

const compareRows = (a: LiveRow, b: LiveRow): number =>
  ((parseMicros(a.submitted_at) ?? 0) - (parseMicros(b.submitted_at) ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * The bulk Trash of guard sound-offs: ONE row per locked call. Guards are independent (the lock is per guard), so up to
 * `concurrency` guards run at once; the rows of one guard stay strictly sequential (each judged on what the previous deletion left),
 * guards and rows ascending. Nothing new starts once `budgetMs` has elapsed (the action runs under a 60 s limit): the rest is
 * reported as `notProcessed`. On the first `failed` outcome nothing new is scheduled, EVERY in-flight worker is awaited (its row may
 * really have moved), ambiguous rows are re-read, and only then is the real moved set returned.
 */
export async function runGuardTrashPass(args: {
  rows: readonly LiveRow[]
  trashOne: (row: LiveRow) => Promise<TrashOutcome>
  /** Re-read a row whose failed write left its state unknown. */
  recheck: (row: LiveRow) => Promise<boolean | 'unknown'>
  concurrency?: number
  budgetMs?: number
  now?: () => number
}): Promise<PassResult> {
  const now = args.now ?? Date.now
  const started = now()
  const byGuard = new Map<string, LiveRow[]>()
  for (const r of args.rows) byGuard.set(r.guard_id, [...(byGuard.get(r.guard_id) ?? []), r])
  const groups = [...byGuard.keys()].sort().map((g) => (byGuard.get(g) as LiveRow[]).sort(compareRows))

  const movedIds: string[] = []
  const skippedBy = emptySkippedBy()
  const ambiguous: LiveRow[] = []
  let attempted = 0
  let failed = false
  let nextGroup = 0
  const mayStart = () => !failed && now() - started < (args.budgetMs ?? BULK_TIME_BUDGET_MS)

  const worker = async () => {
    for (;;) {
      if (!mayStart()) return
      const group = groups[nextGroup++]
      if (!group) return
      for (const row of group) {
        if (!mayStart()) return
        attempted++
        let out: TrashOutcome
        try {
          out = await args.trashOne(row)
        } catch {
          out = { kind: 'failed', moved: 'unknown' }
        }
        if (out.kind === 'moved') movedIds.push(row.id)
        else if (out.kind === 'refused') skippedBy[skipKeyOf(out.reason)]++
        else {
          failed = true
          if (out.moved === true) movedIds.push(row.id)
          else if (out.moved === 'unknown') ambiguous.push(row)
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency ?? BULK_GUARD_CONCURRENCY) }, worker))

  const uncertainIds: string[] = []
  for (const row of ambiguous) {
    const moved = await args.recheck(row)
    if (moved === true) movedIds.push(row.id)
    else if (moved === 'unknown') uncertainIds.push(row.id)
  }
  return { movedIds, skippedBy, notProcessed: args.rows.length - attempted, failed, uncertainIds }
}

// ---- Restore ----------------------------------------------------------------------------------------------------------------------

export type RestoreOutcome =
  | { kind: 'restored' }
  | { kind: 'gone' }
  | { kind: 'busy' }
  /** The database refused the restore: it would put the guard at two stores on one work date (#2573). Never `busy`: asking again would loop. */
  | { kind: 'one-store'; error: unknown }
  /** #170: restoring an End (or a Start that would pair with a later End) on the actor's OWN record; refused for every role. Fixed copy (OWN_RECORD_LOCKED_MESSAGE), never retried. */
  | { kind: 'own-record-locked' }
  /** #187: the End at the first later live Start / End instant has a report waiting for review; restoring would re-anchor it. Fixed copy in the caller, never retried. */
  | { kind: 'report-pending' }
  | { kind: 'error'; error: unknown }

/** The fixed refusal copy for an End of Duty on the signed-in person's own record (every status of the own-record lock answers it). */
export const OWN_RECORD_LOCKED_MESSAGE = "You can't change your own End of Duty. Ask another SA or admin."

/** Super-admin Restore of ONE guard sound-off under the guard's lock (restore_guard_soundoff_locked: lock -> row FOR UPDATE ->
 *  still in Trash -> restore and the audit row in the same transaction; the one-day-off unique violation propagates as `error`). */
export async function restoreGuardSoundoffLocked(
  admin: AnyClient, actorId: string, id: string, client: { ip: string | null; userAgent: string | null } = { ip: null, userAgent: null },
): Promise<RestoreOutcome> {
  // The request's ip / user agent ride in so the audit row written inside the transaction carries them (R7-B7); the RPC stores a malformed ip as NULL.
  const out = await callLockedRpc(admin, 'restore_guard_soundoff_locked', { p_actor: actorId, p_id: id, p_ip: client.ip, p_user_agent: client.userAgent })
  if (out.kind === 'busy') return { kind: 'busy' }
  if (out.kind === 'error') return isOneStoreViolation(out.error) ? { kind: 'one-store', error: out.error } : { kind: 'error', error: out.error }
  if (out.status === 'ok') return { kind: 'restored' }
  if (out.status === 'gone') return { kind: 'gone' }
  if (out.status === 'own_record_locked') return { kind: 'own-record-locked' }
  if (out.status === 'end_report_pending') return { kind: 'report-pending' }
  // The row moved to another guard while the lock was awaited (R1-B7): a second call locks its NEW guard; the caller asks again as for a busy guard.
  if (out.status === 'conflict') return { kind: 'busy' }
  return { kind: 'error', error: { message: `restore answered ${out.status}` } }
}

// ---- Edit -------------------------------------------------------------------------------------------------------------------------

export type EditRight = 'admin' | 'super-admin' | 'own-report' | 'own-site' | 'cover'

export type EditJudgement = { anchor: Anchor; newAnchor: Anchor; cells: LockCell[]; dates: string[] }

/**
 * Every cell an edit of `row` can rewrite, judged on the snapshot `rows`: the OLD row's (anchor, own date, every row anchored to the date)
 * and, when `next` changes the row's type / store, the NEW row's on the simulated snapshot plus the Ends the change re-anchors
 * (reanchoredCells), plus the existing dtr_entries cell on every date involved. `dates` is what the RPC's DTR pin compares.
 * null = could not be judged (the End is missing from the snapshot, a read failed): the caller refuses a non-admin.
 */
export async function editJudgement(
  admin: AnyClient,
  rows: StartEndRow[],
  row: LiveRow,
  next?: { type: string; detachmentId: string | null },
): Promise<EditJudgement | null> {
  const anchor = anchorFromSnapshot(rows, row)
  if (!anchor) return null
  const nextRow: StartEndRow = { id: row.id, type: next?.type ?? row.type, submitted_at: row.submitted_at, detachment_id: next ? next.detachmentId : row.detachment_id }
  const changed = !!next && (next.type !== row.type || next.detachmentId !== row.detachment_id)
  const sim = changed ? simulateRows(rows, row, nextRow) : rows
  const newAnchor = changed ? anchorFromSnapshot(sim, nextRow) : anchor
  if (!newAnchor) return null
  const cells: LockCell[] = [...editCellsFromRows(row, anchor, rows)]
  const dates = new Set<string>([anchor.workDate, newAnchor.workDate])
  if (changed) {
    cells.push(...editCellsFromRows({ ...nextRow, guard_id: row.guard_id }, newAnchor, sim))
    if (next && next.type !== row.type) {
      const moved = reanchoredCells(rows, { id: row.id, type: row.type, submitted_at: row.submitted_at, detachment_id: row.detachment_id }, { type: next.type, detachmentId: next.detachmentId })
      cells.push(...moved)
      for (const c of moved) dates.add(c.workDate)
    }
  }
  const dtr = await loadDtrCellCells(admin, row.guard_id, [...dates])
  if (!dtr) return null
  return { anchor, newAnchor, cells: dedupeCells([...cells, ...dtr]), dates: [...dates] }
}

export type EditStatus =
  | 'ok' | 'gone' | 'conflict' | 'period_closed' | 'unknown' | 'refused' | 'busy' | 'one-day-off' | 'one-store' | 'report_linked' | 'failed'
  // #3342 (20270218100300): the own End window and the staff rules, answered by the database
  | 'own_record_locked' | 'end_locked' | 'end_report_linked' | 'end_store_required' | 'report_reason_missing' | 'reason_required' | 'end_report_pending'

/** edit_guard_soundoff_locked: the patch is applied under the guard's lock after the snapshot / right / period re-check. The patch keys
 *  an actor may send depend on `right` (type: admin | super-admin; detachment_id: admin | super-admin | own-report; shift / hours / reason: any; super-admin = an active super_admin
 *  profile re-read under the lock, for super-admin-only tools): another
 *  key is refused by the RPC (22023), so a caller leaves keys it may not change OUT of the patch. */
export async function editGuardSoundoffLocked(admin: AnyClient, a: {
  actorId: string
  right: EditRight
  row: LiveRow
  patch: Record<string, unknown>
  rows: readonly StartEndRow[]
  cells: readonly LockCell[]
  dates: readonly string[]
  unconfirmDate: string | null
  /** The shift / hours the form loaded: pinned under the lock (p_expected_row), so a correction that landed meanwhile is a `conflict`. */
  loaded?: LoadedValues | null
}): Promise<{ status: EditStatus; error?: { code?: string; message?: string } | null; /** An ok in-window own End edit: did the database file a report for the new hours? */ report?: 'filed' | 'none' }> {
  const out = await callLockedRpc(admin, 'edit_guard_soundoff_locked', {
    p_actor: a.actorId,
    p_id: a.row.id,
    p_right: a.right,
    p_patch: a.patch,
    p_expected_row: { ...expectedRowArg(a.row), ...(a.loaded ? { shift: a.loaded.shift, hours_rendered: a.loaded.hours } : {}) },
    p_rows: rowsArg(a.rows),
    p_cells: cellsArg(a.cells),
    p_dates: [...a.dates],
    p_unconfirm_date: a.unconfirmDate,
  })
  if (out.kind === 'busy') return { status: 'busy' }
  if (out.kind === 'error') {
    if (isOneDayOffViolation(out.error)) return { status: 'one-day-off' }
    // the trigger's refusal (#2573): its own status, never `conflict` (a re-judge would only loop to "busy"); the error rides along so the caller words it
    if (isOneStoreViolation(out.error)) return { status: 'one-store', error: out.error as { code?: string; message?: string } | null }
    return { status: 'failed', error: out.error as { code?: string; message?: string } | null }
  }
  switch (out.status) {
    case 'ok': return { status: 'ok', report: out.data?.report === 'filed' ? 'filed' : 'none' }
    case 'gone': case 'conflict': case 'period_closed': case 'unknown': case 'refused': case 'report_linked':
    case 'own_record_locked': case 'end_locked': case 'end_report_linked': case 'end_store_required': case 'report_reason_missing': case 'reason_required': case 'end_report_pending':
      return { status: out.status }
    default: return { status: 'failed', error: { message: `edit answered ${out.status}` } }
  }
}
