'use server'

import { revalidatePath } from 'next/cache'
import {
  requireSAScope,
  getSaActionableDetachmentIds,
  intersectAllowed,
  periodLockState,
  periodLockStateInRange,
  periodLockMessage,
  REASON_CODES,
  type PeriodLockState,
  type ReasonCode,
} from '@/lib/dtr-scope'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { chunkIds, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isNonWorkingStatus } from '@/lib/dtr/hours'
import { CORRECTION_HOURS_ERROR, isCorrectionHoursInRange } from '@/lib/soundoff/hours-range'
import { dtrRowRevision } from '@/lib/dmc/build-day-cell'
import { darOwnedRefusal, darOwnedText, isDarOwnedError } from '@/lib/dmc/dar-site-guard'
import { withDeadlockRetry, DEADLOCK_BUSY_TEXT } from '@/lib/dar/db-error'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { OWN_DTR_RECORD_REFUSED, GUARD_ID_INVALID, canonicalUuid, isOwnDtrRefusedError, ownDtrGuardIds } from '@/lib/dtr/own-record'
import { loadDarContext } from '@/lib/dmc/dar-context'
import { openDarConflictKeys, type DarCellRow, type DarEntriesByDet } from '@/lib/dmc/decorate-dar-blocks'
import type { SoundoffSession } from '@/lib/dmc/dar-source'
import { MAX_CLEAN_CONFIRM, hasUncountedTime, isCleanDtrCell } from '@/lib/dmc/clean-cell'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

// Re-bind to local names so existing call sites keep compiling.
const requireSA = requireSAScope

// Every DTR write below is ONE request: a deadlock (40P01) rolls it back whole, so repeating that one request is safe (audit rows
// and revalidation stay outside the retry; the flags are refreshed by the AFTER INSERT/UPDATE/DELETE trigger in the write's own transaction). 40P01 only: these writers handle every other code themselves.
const retryWrite = <T extends { error?: { code?: string | null } | null }>(run: () => PromiseLike<T>, label: string) =>
  withDeadlockRetry(run, { label, deadlockOnly: true })
/** The text for a failed write: a deadlock that outlived every retry gets the fixed busy copy, never the raw database message. */
const writeErrorText = (e: { code?: string; message?: string }) =>
  e.code === '40P01' ? DEADLOCK_BUSY_TEXT : userFacingDbError(e, 'Could not save. Please try again.')
/** #3259: the text for a failed single-cell write; the database's own-record refusal (a race with an account link) gets the same sentence as the app check. */
const singleWriteErrorText = (e: { code?: string; message?: string }) => (isOwnDtrRefusedError(e) ? OWN_DTR_RECORD_REFUSED : writeErrorText(e))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const excludeOwnGuards = (q: any, ownIds: Set<string>) => (ownIds.size ? q.not('guard_id', 'in', `(${[...ownIds].join(',')})`) : q)

/**
 * Run a bulk `dtr_entries` UPDATE scoped to `detachmentIds`, chunking the
 * `.in()` filter and summing the affected-row counts.
 *
 * Two caps make the naive one-shot version wrong, and both fail SILENTLY —
 * which on a write path means the action reports a plausible number while
 * having touched the wrong set of rows:
 *
 *  1. URL length. `intersectAllowed` returns the request unchanged for
 *     admins, so an admin confirming a whole McDonald's payroll period sends
 *     all 223 detachment UUIDs (~8KB) in the query string, past the point
 *     where Vercel truncates it. (CLAUDE.md: "Do NOT stuff 100+ UUIDs into
 *     .in() / .or() filters".) Hence chunks of `IN_CHUNK_SIZE`.
 *
 *  2. The 1000-row representation cap. `.select('id')` on a PATCH returns at
 *     most `db-max-rows` rows, so counting `data.length` under-reports any
 *     bulk confirm larger than that — and a full McDo period is far larger.
 *     `{ count: 'exact' }` reports the true affected-row count via
 *     Content-Range, independent of how many rows come back in the body.
 *
 * Chunks run sequentially rather than in parallel: these are writes against
 * one table, and a serial loop keeps the failure mode legible (everything
 * before the failing chunk is applied, nothing after). Both callers' filters
 * are idempotent — confirm only matches `confirmed_at IS NULL`, unconfirm
 * only matches `confirmed_at IS NOT NULL` — so a retry after a partial
 * failure completes the job rather than double-applying it.
 */
async function updateDtrEntriesChunked(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[],
  patch: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  applyFilters: (q: any) => any,
): Promise<{ count: number; error?: string }> {
  let total = 0
  for (const chunk of chunkIds(detachmentIds)) {
    // Retry ONLY this chunk (the ones before it are committed and counted in `total`).
    const { data, count, error } = await retryWrite(async () => await applyFilters(
      supabase.from('dtr_entries').update(patch).in('detachment_id', chunk),
    ).select('id', { count: 'exact' }), 'dtr-bulk-confirm-chunk')
    if (error) return { count: total, error: writeErrorText(error) }
    total += count ?? (data ?? []).length
  }
  return { count: total }
}

export async function confirmDtrEntries(
  detachmentIds: string[],
  dateStart: string,
  dateEnd: string,
  path: string,
): Promise<{ error?: string; confirmed: number; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error, confirmed: 0 }
  if (!user) return { error: 'Not authenticated', confirmed: 0 }
  if (!detachmentIds.length) return { confirmed: 0 }

  const limit = await gate('soundoff_bulk_confirm', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ...rateLimitError(limit, 'soundoff_bulk_confirm'), confirmed: 0 }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  const scoped = intersectAllowed(detachmentIds, allowed)
  if (!scoped.length) return { error: 'No accessible detachments in request.', confirmed: 0 }

  const lockError = isAdmin ? null : periodLockMessage(await periodLockStateInRange(supabase, scoped, dateStart, dateEnd))
  if (lockError) return { error: lockError, confirmed: 0 }

  // #3259: a non-admin's own cells are left out of the update (the database refuses a write on them, which would fail the whole chunk).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error, confirmed: 0 }

  const { count: confirmedCount, error: updateError } = await updateDtrEntriesChunked(
    supabase,
    scoped,
    { confirmed_by: user.id, confirmed_at: new Date().toISOString() },
    (q) => excludeOwnGuards(q.gte('work_date', dateStart).lte('work_date', dateEnd).is('confirmed_at', null), own.ids),
  )

  // Audit + revalidate even on a partial failure: the chunks that landed are
  // real writes and must not go unrecorded, and the grid needs to re-render
  // to show them.
  if (confirmedCount > 0) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dtr.entry.confirm,
      resourceType: 'dtr_entries',
      metadata: {
        count: confirmedCount, detachment_ids: scoped,
        date_start: dateStart, date_end: dateEnd,
        ...(updateError ? { partial: true, error: updateError } : {}),
      },
    }).catch(() => {})
  }
  revalidatePath(path)
  if (updateError) return { error: updateError, confirmed: confirmedCount }
  return { confirmed: confirmedCount }
}

export async function confirmDay(
  detachmentIds: string[],
  workDate: string,
  path: string,
): Promise<{ error?: string; confirmed: number }> {
  return confirmDtrEntries(detachmentIds, workDate, workDate, path)
}

export async function unconfirmDtrEntries(
  detachmentIds: string[],
  dateStart: string,
  dateEnd: string,
  path: string,
): Promise<{ error?: string; unconfirmed: number; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error, unconfirmed: 0 }
  if (!user) return { error: 'Not authenticated', unconfirmed: 0 }
  if (!detachmentIds.length) return { unconfirmed: 0 }

  const limit = await gate('soundoff_bulk_confirm', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ...rateLimitError(limit, 'soundoff_bulk_confirm'), unconfirmed: 0 }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  const scoped = intersectAllowed(detachmentIds, allowed)
  if (!scoped.length) return { error: 'No accessible detachments in request.', unconfirmed: 0 }

  const lockError = isAdmin ? null : periodLockMessage(await periodLockStateInRange(supabase, scoped, dateStart, dateEnd))
  if (lockError) return { error: lockError, unconfirmed: 0 }

  // #3259: a non-admin's own cells are left out of the update (see confirmDtrEntries).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error, unconfirmed: 0 }

  const { count: unconfirmedCount, error: updateError } = await updateDtrEntriesChunked(
    supabase,
    scoped,
    { confirmed_by: null, confirmed_at: null },
    (q) => excludeOwnGuards(q.gte('work_date', dateStart).lte('work_date', dateEnd).not('confirmed_at', 'is', null), own.ids),
  )

  // Partial failures are audited + revalidated — see confirmDtrEntries.
  if (unconfirmedCount > 0) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dtr.entry.unconfirm,
      resourceType: 'dtr_entries',
      metadata: {
        count: unconfirmedCount, detachment_ids: scoped,
        date_start: dateStart, date_end: dateEnd,
        ...(updateError ? { partial: true, error: updateError } : {}),
      },
    }).catch(() => {})
  }
  revalidatePath(path)
  if (updateError) return { error: updateError, unconfirmed: unconfirmedCount }
  return { unconfirmed: unconfirmedCount }
}

export async function unconfirmDay(
  detachmentIds: string[],
  workDate: string,
  path: string,
): Promise<{ error?: string; unconfirmed: number }> {
  return unconfirmDtrEntries(detachmentIds, workDate, workDate, path)
}

/** The cell as the confirmer's screen showed it: a confirm lands only if the cell is still that (R4-B2). */
export type DisplayedDtrScope = {
  detachmentId: string | null; storeId: string | null; status: string; timeIn: string | null; timeOut: string | null
  /** #2974: the row revision the screen showed (typed strictly on the server: a number or null, a string or null) (the hours it displayed, hours_rendered ?? hours_worked, + the last manual edit's stamp): an Edit Cell that kept the scope still changes them. */
  hours: number | null; editedAt: string | null
  /** R1-B1: dtr_entries.updated_at as epoch microseconds (dtrRowRevision): advances on every write, so a change that is later reverted (a DAR amendment restored) still makes the dialog stale. */
  rev: number | null
}
const CELL_CHANGED = 'This duty changed after you opened it. Reload the page and check it again.'

const isTextOrNull = (v: unknown) => v === null || typeof v === 'string'
const isNumberOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v))
/** The screen's account of a cell is whole and strictly typed: `''` or `false` as hours would coerce to a zero-hour cell's 0. */
function isDisplayedScope(value: unknown): value is DisplayedDtrScope {
  const s = value as Partial<Record<keyof DisplayedDtrScope, unknown>> | null | undefined
  return !!s && [s.detachmentId, s.storeId, s.timeIn, s.timeOut, s.editedAt].every(isTextOrNull)
    && typeof s.status === 'string' && isNumberOrNull(s.hours) && isNumberOrNull(s.rev)
}

/**
 * Whether a dtr_entries row is still the cell the screen showed, shared by the single and the clean-entries confirm. R5-B1: a later
 * Start at the same post + store restores `present` on that same id with a new time in, so the shown times are part of the scope.
 * `withRev` is off on the single confirm's lost-race re-read: the winner's own confirm may bump updated_at, and it confirmed the very cell shown.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isShownCell(r: any, shown: DisplayedDtrScope, withRev = true) {
  const toNum = (v: unknown) => (v == null ? null : Number(v))
  return (r.detachment_id ?? null) === shown.detachmentId && (r.store_id ?? null) === shown.storeId && r.status === shown.status &&
    (r.time_in ?? null) === shown.timeIn && (r.time_out ?? null) === shown.timeOut &&
    // #2974: Edit Cell can save other hours on the same scope and times; numeric may arrive as a string
    toNum(r.hours_rendered ?? r.hours_worked) === toNum(shown.hours) && (r.manually_edited_at ?? null) === shown.editedAt &&
    (!withRev || dtrRowRevision(r.updated_at) === shown.rev)
}

// The columns a hand edit overwrites and every other writer (a correction, a sound-off or DAR amend, a confirm) also moves; none of them is touched by
// the flag recompute (unlike updated_at, which it bumps), so a write pinned to them fails only on a real change by someone else.
const REVISION_COLUMNS = ['status', 'hours_rendered', 'hours_worked', 'time_in', 'time_out', 'manually_edited_at', 'confirmed_at'] as const
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pinRevision = (q: any, row: Record<string, unknown>) =>
  REVISION_COLUMNS.reduce((acc, col) => (row[col] === null || row[col] === undefined ? acc.is(col, null) : acc.eq(col, row[col])), q)

/**
 * The compare-and-set confirm of one cell as `existing` read it (the single confirm). The write
 * lands only on the cell as it was read (#2763 R3-B2): a Day-Off that replaced it since (new post / store, status day_off) matches
 * nothing, so its replacement is never confirmed on this read. A null column is pinned with IS NULL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildConfirmUpdate(supabase: any, entryId: string, existing: Record<string, unknown>, userId: string, confirmedAt: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pin = (q: any, col: string, v: unknown) => (v === null || v === undefined ? q.is(col, null) : q.eq(col, v))
  let upd = supabase
    .from('dtr_entries')
    .update({ confirmed_by: userId, confirmed_at: confirmedAt })
    .eq('id', entryId)
    // R4-B3: the first confirm wins; a second one must not overwrite confirmed_by / confirmed_at (the audit trigger logs only NULL -> value)
    .is('confirmed_at', null)
  // updated_at is pinned as the exact string read: it moves on every writer, including one that restores the shown times
  // both hour columns are pinned beside manually_edited_at because the sound-off / DAR writers change hours without stamping it
  for (const col of ['detachment_id', 'store_id', 'status', 'time_in', 'time_out', 'hours_rendered', 'hours_worked', 'manually_edited_at', 'updated_at'] as const) upd = pin(upd, col, existing[col])
  return upd.select('id')
}

export async function confirmDtrEntry(
  entryId: string,
  path: string,
  shown: DisplayedDtrScope,
): Promise<{ error?: string; ok?: boolean; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('dtr_confirm', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'dtr_entries',
    resourceId: entryId,
  })
  if (!limit.allowed) return rateLimitError(limit, 'dtr_confirm')

  const { data: existing } = await (supabase as any)
    .from('dtr_entries')
    .select('guard_id, detachment_id, store_id, status, time_in, time_out, hours_rendered, hours_worked, manually_edited_at, updated_at, work_date, confirmed_at')
    .eq('id', entryId)
    .maybeSingle()
  if (!existing) return { error: 'Entry not found' }
  // R4-B2: a Day-Off that replaced the cell in place keeps its id, so the id alone cannot tell the cell the confirmer looked at from its replacement. Missing or different scope = stale.
  if (!isDisplayedScope(shown) || !isShownCell(existing, shown)) return { error: CELL_CHANGED }
  if (existing.confirmed_at) return { ok: true }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  if (allowed !== null && !allowed.includes(existing.detachment_id)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // #3259: a non-admin does not confirm a cell on their own record (fails closed on an unreadable lookup).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  if (own.ids.has(existing.guard_id)) return { error: OWN_DTR_RECORD_REFUSED }
  // Fail closed (periodLockState): an unreadable lock is "try again", not "open".
  const lockError = isAdmin ? null : periodLockMessage(await periodLockState(supabase, existing.detachment_id, existing.work_date))
  if (lockError) return { error: lockError }

  const confirmedAt = new Date().toISOString()
  const { data: confirmedRows, error: updateError } = await retryWrite(
    async () => await buildConfirmUpdate(supabase, entryId, existing, user.id, confirmedAt), 'dtr-confirm')

  if (updateError) return { error: singleWriteErrorText(updateError) }
  if (!confirmedRows?.length) {
    // lost a race: fine if the winner confirmed the very cell shown, otherwise it moved or was unconfirmed meanwhile
    const { data: now } = await (supabase as any).from('dtr_entries').select('detachment_id, store_id, status, time_in, time_out, hours_rendered, hours_worked, manually_edited_at, confirmed_at').eq('id', entryId).maybeSingle()
    return now?.confirmed_at && isShownCell(now, shown, false) ? { ok: true } : { error: CELL_CHANGED }
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.dtr.entry.confirm,
    resourceType: 'dtr_entries',
    resourceId: entryId,
    metadata: { detachment_id: existing.detachment_id, work_date: existing.work_date },
  }).catch(() => {})
  revalidatePath(path)
  return { ok: true }
}

/** A row as confirmCleanDtrEntries reads it: the cleanliness facts plus every column the database compares before it confirms. */
type CleanCandidate = DarCellRow & {
  id: string; guard_id: string; detachment_id: string | null; store_id: string | null; work_date: string
  is_extension: boolean; flag_type: string | null; confirmed_at: string | null
}
const SUPERVISOR_DMC_PATH = '/dashboard/supervisors-portal/dmc'
/** Database calls (and lock reads) in flight at once. */
const CLEAN_CONFIRM_WINDOW = 6

/** The entries of a well-formed request, keyed by id in canonical spelling; null for anything else. */
function cleanConfirmEntries(input: unknown): Map<string, DisplayedDtrScope> | null {
  const { entries, path } = (input ?? {}) as { entries?: unknown; path?: unknown }
  if (path !== SUPERVISOR_DMC_PATH || !Array.isArray(entries) || entries.length < 1 || entries.length > MAX_CLEAN_CONFIRM) return null
  const shownById = new Map<string, DisplayedDtrScope>()
  for (const e of entries as unknown[]) {
    const id = canonicalUuid((e as { id?: unknown } | null)?.id)
    if (!id || shownById.has(id) || !isDisplayedScope(e)) return null
    shownById.set(id, e)
  }
  return shownById
}

/**
 * #535: confirm the entries the supervisors' DMC showed as clean. Each one is read again and confirmed only if it is in the
 * caller's scope, not their own record, in an open period, still clean (lib/dmc/clean-cell.ts) and still the cell the screen showed;
 * the rest are counted as skipped. Each write is one confirm_clean_dtr_entry call for one row, never an update by site and date
 * range: it re-checks the row, its flag, the period and the compared sound-off under locks, in one transaction.
 */
export async function confirmCleanDtrEntries(input: {
  entries: ({ id: string } & DisplayedDtrScope)[]
  path: string
}): Promise<{ ok: true; data: { confirmed: number; skipped: number } } | { error: string }> {
  const shownById = cleanConfirmEntries(input)
  if (!shownById) return { error: "That selection isn't valid. Reload the page and try again." }

  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('soundoff_bulk_confirm', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { error: rateLimitError(limit, 'soundoff_bulk_confirm').message }

  let read: CleanCandidate[]
  try {
    read = await selectInChunksStrict<CleanCandidate>([...shownById.keys()], (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('dtr_entries')
        .select('id, guard_id, detachment_id, store_id, work_date, status, time_in, time_out, hours_rendered, hours_worked, is_extension, flag_type, source, manually_edited_at, confirmed_at, updated_at')
        .in('id', chunk))
  } catch (e) {
    console.error('[dtr] clean confirm read failed', { error: e })
    return { error: "Couldn't read these entries — try again." }
  }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  // A cell with no post (detachment_id null) is read-only in the grid: never confirmed from here.
  let rows = read.filter((r) => r.detachment_id !== null && (allowed === null || allowed.includes(r.detachment_id)))

  // #3259: a non-admin does not confirm a cell on their own record (fails closed on an unreadable lookup).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  rows = rows.filter((r) => !own.ids.has(r.guard_id))

  // Fail closed per site and date: a closed or unreadable one drops its own rows only.
  if (!isAdmin) {
    const lockKey = (r: CleanCandidate) => `${r.detachment_id}|${r.work_date}`
    const keys = [...new Set(rows.map(lockKey))]
    const states = new Map<string, PeriodLockState>()
    for (let i = 0; i < keys.length; i += CLEAN_CONFIRM_WINDOW) {
      await Promise.all(keys.slice(i, i + CLEAN_CONFIRM_WINDOW).map(async (key) => {
        const [detachmentId, workDate] = key.split('|')
        states.set(key, await periodLockState(supabase, detachmentId, workDate))
      }))
    }
    const open = rows.filter((r) => states.get(lockKey(r)) === 'open')
    if (!open.length && rows.length) {
      return { error: periodLockMessage([...states.values()].includes('unknown') ? 'unknown' : 'closed')! }
    }
    rows = open
  }

  // Disagreements are read with the service role, so only for the sites already in scope. Unreadable = ownership unknown.
  const cellKey = (r: CleanCandidate) => `${r.detachment_id}|${r.guard_id}|${r.work_date}`
  let conflicts = new Set<string>()
  // The sound-off session each cell was compared with: the database refuses the confirm when it is no longer that one.
  const sessions = new Map<string, SoundoffSession>()
  if (rows.length) {
    const dates = rows.map((r) => r.work_date).sort()
    const darCtx = await loadDarContext({
      detachmentIds: [...new Set(rows.map((r) => r.detachment_id!))], periodStart: dates[0], periodEnd: dates[dates.length - 1],
    })
    if (darCtx.error) return { error: "Couldn't check the DAR comparison — try again." }
    const entriesByDet: DarEntriesByDet = new Map()
    for (const r of rows) {
      const byGuard = entriesByDet.get(r.detachment_id!) ?? new Map<string, Map<string, DarCellRow>>()
      entriesByDet.set(r.detachment_id!, byGuard)
      const byDate = byGuard.get(r.guard_id) ?? new Map<string, DarCellRow>()
      byGuard.set(r.guard_id, byDate.set(r.work_date, r))
    }
    conflicts = openDarConflictKeys(darCtx, entriesByDet)
    for (const list of darCtx.sessionsByDet.values()) for (const s of list) sessions.set(`${s.detachmentId}|${s.guardId}|${s.workDate}`, s)
  }

  const today = getRequestTodayPHT()
  const eligible = rows.filter((r) => isShownCell(r, shownById.get(r.id)!) && isCleanDtrCell({
    workDate: r.work_date, status: r.status, hours: r.hours_rendered ?? r.hours_worked, confirmed: !!r.confirmed_at,
    flagType: r.flag_type, isExtension: r.is_extension, handEdited: !!r.manually_edited_at, uncountedTime: hasUncountedTime(r),
    darConflict: conflicts.has(cellKey(r)), readOnly: false,
  }, today))

  const confirmed: CleanCandidate[] = []
  let writeError = null as string | null
  for (let i = 0; i < eligible.length && !writeError; i += CLEAN_CONFIRM_WINDOW) {
    await Promise.all(eligible.slice(i, i + CLEAN_CONFIRM_WINDOW).map(async (row) => {
      const session = sessions.get(cellKey(row))
      const { data, error: rpcError } = await retryWrite(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async () => await (createAdminClient() as any).rpc('confirm_clean_dtr_entry', {
          p_entry_id: row.id,
          p_actor: user.id,
          p_expected: {
            detachment_id: row.detachment_id, store_id: row.store_id, status: row.status, time_in: row.time_in, time_out: row.time_out,
            hours_rendered: row.hours_rendered, hours_worked: row.hours_worked, updated_at: row.updated_at,
          },
          p_session: session
            ? { start_at: session.startAt, end_at: session.endAt, is_day_off: session.isDayOff, hours: session.hours }
            : null,
        }), 'dtr-confirm-clean')
      if (rpcError) writeError = singleWriteErrorText(rpcError)
      else if (data === 'confirmed') confirmed.push(row) // 'changed' / 'closed': skipped
    }))
  }

  if (confirmed.length) {
    const dates = confirmed.map((r) => r.work_date).sort()
    void logAuditEvent({
      action: AUDIT_ACTIONS.dtr.entry.confirm,
      resourceType: 'dtr_entries',
      metadata: {
        count: confirmed.length, detachment_ids: [...new Set(confirmed.map((r) => r.detachment_id))],
        date_start: dates[0], date_end: dates[dates.length - 1],
        ...(writeError ? { partial: true } : {}),
      },
    }).catch(() => {})
  }
  revalidatePath(input.path)
  if (writeError) return { error: `Confirmed ${confirmed.length}, then a save failed. ${writeError}` }
  return { ok: true, data: { confirmed: confirmed.length, skipped: shownById.size - confirmed.length } }
}

export async function unconfirmDtrEntry(
  entryId: string,
  path: string,
): Promise<{ error?: string; ok?: boolean; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('dtr_confirm', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'dtr_entries',
    resourceId: entryId,
  })
  if (!limit.allowed) return rateLimitError(limit, 'dtr_confirm')

  const { data: existing } = await (supabase as any)
    .from('dtr_entries')
    .select('guard_id, detachment_id, work_date, confirmed_at')
    .eq('id', entryId)
    .maybeSingle()
  if (!existing) return { error: 'Entry not found' }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  if (allowed !== null && !allowed.includes(existing.detachment_id)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // #3259: a non-admin does not unconfirm a cell on their own record (fails closed on an unreadable lookup).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  if (own.ids.has(existing.guard_id)) return { error: OWN_DTR_RECORD_REFUSED }
  // Fail closed (periodLockState): an unreadable lock is "try again", not "open".
  const lockError = isAdmin ? null : periodLockMessage(await periodLockState(supabase, existing.detachment_id, existing.work_date))
  if (lockError) return { error: lockError }

  // Already unconfirmed (a second request that read after the first committed): nothing to change, so nothing is written and no transition is audited.
  // A matched row would be returned even though the assigned values equal the stored ones, so the count below could not tell this no-op from a real unconfirm.
  if (existing.confirmed_at == null) return { ok: true }

  // Pinned to the confirmation that was read (confirmed_at: the flag recompute never touches it, unlike updated_at), so a retry cannot clear
  // a confirmation another user made in between; the rows that really changed are read back, so a row that is gone or that RLS hides
  // (0 rows, no error) is never "unconfirmed" and never audited.
  const buildUnconfirm = () =>
    (supabase as any).from('dtr_entries').update({ confirmed_by: null, confirmed_at: null }).eq('id', entryId).eq('confirmed_at', existing.confirmed_at).select('id')
  const { data: unconfirmedRows, error: updateError } = await retryWrite(async () => await buildUnconfirm(), 'dtr-unconfirm')

  if (updateError) return { error: singleWriteErrorText(updateError) }
  if (!unconfirmedRows?.length) return { error: CELL_CHANGED }
  void logAuditEvent({
    action: AUDIT_ACTIONS.dtr.entry.unconfirm,
    resourceType: 'dtr_entries',
    resourceId: entryId,
    metadata: { detachment_id: existing.detachment_id, work_date: existing.work_date },
  }).catch(() => {})
  revalidatePath(path)
  return { ok: true }
}

export async function editDtrEntry(
  input: {
    entryId: string
    hoursRendered: number | null
    status: 'present' | 'absent' | 'day_off' | 'leave'
    reasonCode: ReasonCode
    reasonDetail: string | null
    shift?: 'DS' | 'NS' | null
  },
  path: string,
): Promise<{ error?: string; ok?: boolean; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'dtr_entries',
    resourceId: input.entryId,
  })
  if (!limit.allowed) return rateLimitError(limit, 'dtr_edit')

  if (!REASON_CODES.includes(input.reasonCode)) {
    return { error: 'Invalid reason code' }
  }
  if (input.reasonCode === 'other' && !input.reasonDetail?.trim()) {
    return { error: 'Reason detail required for "Other"' }
  }
  // Same 0-48 as the cell modal, for everyone: numeric(5,2) overflows on a typo and 500 would bill (#2651).
  if (!isNonWorkingStatus(input.status) && !isCorrectionHoursInRange(input.hoursRendered)) {
    return { error: CORRECTION_HOURS_ERROR }
  }

  const { data: existing, error: fetchErr } = await (supabase as any)
    .from('dtr_entries')
    .select(`id, guard_id, detachment_id, work_date, ${REVISION_COLUMNS.join(', ')}`)
    .eq('id', input.entryId)
    .single()

  if (fetchErr || !existing) return { error: fetchErr?.message ?? 'Entry not found' }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  if (allowed !== null && !allowed.includes(existing.detachment_id)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // #3259: a non-admin does not edit a cell on their own record (fails closed on an unreadable lookup).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  if (own.ids.has(existing.guard_id)) return { error: OWN_DTR_RECORD_REFUSED }
  // Fail closed (periodLockState): an unreadable lock is "try again", not "open".
  const lockError = isAdmin ? null : periodLockMessage(await periodLockState(supabase, existing.detachment_id, existing.work_date))
  if (lockError) return { error: lockError }
  // DAR-owned (site, date): hours are recorded in the DAR, not here. The database guard on
  // dtr_entries is the backstop; this is the friendly refusal, before any write.
  const darRefusal = await darOwnedRefusal(existing.detachment_id, { from: existing.work_date, to: existing.work_date })
  if (darRefusal) return { error: darRefusal }

  const updatePayload: Record<string, unknown> = {
    hours_rendered: input.hoursRendered,
    status: input.status,
    manually_edited_by: user.id,
    manually_edited_at: new Date().toISOString(),
    edit_reason_code: input.reasonCode,
    edit_reason_detail: input.reasonDetail ?? null,
    confirmed_by: null,
    confirmed_at: null,
  }
  if (isNonWorkingStatus(input.status)) {
    // Clearing `hours_rendered` alone left the raw clock columns behind, so a
    // Present cell flipped to Day-off still billed a full shift through the
    // `hours_rendered ?? hours_worked` fallback while rendering "D". Match what
    // the sound-off trigger writes for a day-off (20260702160000): no clock
    // time, no hours.
    updatePayload.hours_worked = 0
    updatePayload.hours_rendered = null
    updatePayload.time_in = null
    updatePayload.time_out = null
    updatePayload.is_extension = false
    updatePayload.is_undertime = false
  }
  if (input.shift !== undefined) updatePayload.shift = input.shift
  // The scope, period and DAR-owned checks above were made against the cell as READ: scope the write to that site, so a cell the DAR
  // moved to another site in between (a correction that waited behind a guard move) matches nothing instead of being edited with
  // the old site's checks. RLS also filters a denied row to 0 rows with no error, so 0 rows is never "saved".
  // A NULL site (ON DELETE SET NULL) never matches `.eq`, so it needs `.is`.
  // Also pinned to the hours / status / confirmation / last-edit stamp that were read, so a retry that waited behind a deadlock cannot
  // overwrite a correction another user committed in between (0 rows = the changed-record answer below).
  const buildScopedUpdate = () => {
    const scopedUpdate = (supabase as any)
      .from('dtr_entries')
      .update(updatePayload)
      .eq('id', input.entryId)
    return pinRevision(existing.detachment_id == null
      ? scopedUpdate.is('detachment_id', null)
      : scopedUpdate.eq('detachment_id', existing.detachment_id), existing,
    ).select('id')
  }
  const { data: updated, error: updateErr } = await retryWrite(async () => await buildScopedUpdate(), 'dtr-hand-edit')

  if (updateErr) return { error: isDarOwnedError(updateErr) ? darOwnedText(existing.work_date) : singleWriteErrorText(updateErr) }
  if (!updated || updated.length === 0) return { error: 'This time record changed while you were editing. Reload and try again.' }

  void logAuditEvent({
    action: AUDIT_ACTIONS.dtr.entry.edit,
    resourceType: 'dtr_entries',
    resourceId: input.entryId,
    metadata: {
      detachment_id: existing.detachment_id,
      work_date:     existing.work_date,
      reason_code:   input.reasonCode,
      changed:       Object.keys(updatePayload).filter((k) => !['manually_edited_by','manually_edited_at','confirmed_by','confirmed_at'].includes(k)),
    },
  }).catch(() => {})

  revalidatePath(path)
  return { ok: true }
}

export async function createDtrEntry(
  input: {
    guardId: string
    detachmentId: string
    workDate: string
    hoursRendered: number
    shift?: 'DS' | 'NS' | null
    reasonDetail?: string
  },
  path: string,
): Promise<{ error?: string; ok?: boolean; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'dtr_entries',
  })
  if (!limit.allowed) return rateLimitError(limit, 'dtr_edit')

  if (!isCorrectionHoursInRange(input.hoursRendered)) return { error: CORRECTION_HOURS_ERROR }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  if (allowed !== null && !allowed.includes(input.detachmentId)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // #3259: a non-admin does not add a cell on their own record (fails closed on an unreadable lookup). The id is judged, inserted and looked up in its canonical spelling:
  // Postgres reads an uppercase / braced uuid as the same employee, which the own set (canonical text) would not match.
  const guardId = canonicalUuid(input.guardId)
  if (!guardId) return { error: GUARD_ID_INVALID }
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  if (own.ids.has(guardId)) return { error: OWN_DTR_RECORD_REFUSED }
  // Fail closed (periodLockState): an unreadable lock is "try again", not "open".
  const lockError = isAdmin ? null : periodLockMessage(await periodLockState(supabase, input.detachmentId, input.workDate))
  if (lockError) return { error: lockError }
  const darRefusal = await darOwnedRefusal(input.detachmentId, { from: input.workDate, to: input.workDate })
  if (darRefusal) return { error: darRefusal }

  const { error: insertErr } = await retryWrite(async () => await (supabase as any)
    .from('dtr_entries')
    .insert({
      guard_id: guardId,
      detachment_id: input.detachmentId,
      work_date: input.workDate,
      hours_rendered: input.hoursRendered,
      hours_worked: input.hoursRendered,
      status: 'present',
      shift: input.shift ?? null,
      is_extension: false,
      manually_edited_by: user.id,
      manually_edited_at: new Date().toISOString(),
      edit_reason_code: 'no_soundoff_submitted',
      edit_reason_detail: input.reasonDetail ?? null,
    }), 'dtr-hand-create')

  if (insertErr) {
    if ((insertErr as { code?: string }).code === '23505') {
      const friendly = await describeExistingDtrEntry(guardId, input.workDate, input.detachmentId, allowed)
      if (friendly) return { error: friendly }
    }
    if (isDarOwnedError(insertErr)) return { error: darOwnedText(input.workDate) }
    return { error: singleWriteErrorText(insertErr) }
  }

  revalidatePath(path)
  return { ok: true }
}

// The (guard_id, work_date) unique key rejects a manual add when the day is not
// actually missing — the row usually exists under a DIFFERENT detachment (the
// guard sound-offed at the wrong site), which the caller's detachment-scoped
// grid can't show. Confirm by re-reading the conflicting row rather than
// trusting any 23505 (see lib/supabase/idempotency.ts for why), and name the
// other site so the encoder can route the fix. Admin client: the existing row
// is by definition often outside the caller's scope — and the caller's own client
// can no longer read it (row-scoped RLS). So the site (and the row's source) is named
// ONLY when that site is in `allowed` (null = admin tier = every site); an
// out-of-scope clash gets a fixed message that leaks nothing about the other site.
async function describeExistingDtrEntry(
  guardId: string,
  workDate: string,
  requestedDetachmentId: string,
  allowed: string[] | null,
): Promise<string | null> {
  const { data: existing } = await (createAdminClient() as any)
    .from('dtr_entries')
    .select('detachment_id, source, status, detachments!detachment_id(name)')
    .eq('guard_id', guardId)
    .eq('work_date', workDate)
    .maybeSingle()

  if (!existing) return null

  if (existing.detachment_id === requestedDetachmentId) {
    return 'This guard already has an entry for this date at this detachment — it may have arrived after the page loaded. Close this dialog and refresh to see it.'
  }

  if (allowed !== null && !(existing.detachment_id && allowed.includes(existing.detachment_id))) {
    return 'This guard already has a time record for this date at a site outside your area. Ask an admin to check it.'
  }

  const detName = existing.detachments?.name ?? 'another detachment'
  if (existing.source === 'soundoff') {
    return `This day isn't missing — the guard's own sound-off recorded it at "${detName}". They likely picked the wrong site when sounding off. Correct that sound-off's detachment (or ask an admin to) instead of adding a new entry here.`
  }
  if (existing.source === 'dar') {
    return `This day isn't missing — the supervisor's DAR recorded it at "${detName}". Correct the DAR entry (or ask an admin to) instead of adding a new entry here.`
  }
  return `This guard already has an entry for this date, recorded at "${detName}". Correct or remove that entry (or ask an admin to) instead of adding a new one here.`
}

export async function deleteDtrEntry(
  entryId: string,
  path: string,
): Promise<{ error?: string; ok?: boolean; message?: string; retryAfter?: number }> {
  const { error, supabase, user, isAdmin } = await requireSA()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'dtr_entries',
    resourceId: entryId,
  })
  if (!limit.allowed) return rateLimitError(limit, 'dtr_edit')

  const { data: existing, error: fetchErr } = await (supabase as any)
    .from('dtr_entries')
    .select(`guard_id, detachment_id, work_date, ${REVISION_COLUMNS.join(', ')}`)
    .eq('id', entryId)
    .single()

  if (fetchErr || !existing) return { error: fetchErr?.message ?? 'Entry not found' }

  const allowed = await getSaActionableDetachmentIds(supabase, user.id, isAdmin)
  if (allowed !== null && !allowed.includes(existing.detachment_id)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // #3259: a non-admin does not delete a cell on their own record: a delete drops the hand-correction stamp and the confirmation, so the self-filed source could re-derive the cell
  // (fails closed on an unreadable lookup).
  const own = await ownDtrGuardIds(user.id, isAdmin)
  if ('error' in own) return { error: own.error }
  if (own.ids.has(existing.guard_id)) return { error: OWN_DTR_RECORD_REFUSED }
  // Fail closed (periodLockState): an unreadable lock is "try again", not "open".
  const lockError = isAdmin ? null : periodLockMessage(await periodLockState(supabase, existing.detachment_id, existing.work_date))
  if (lockError) return { error: lockError }
  const darRefusal = await darOwnedRefusal(existing.detachment_id, { from: existing.work_date, to: existing.work_date })
  if (darRefusal) return { error: darRefusal }

  // Pinned to the site and date the scope / period checks above judged AND to the revision read (a cell that moved or was corrected since matches nothing), and the rows that
  // really went are read back: RLS filters a denied row to 0 rows with no error, so 0 rows is never "deleted".
  const buildDelete = () => {
    const del = (supabase as any).from('dtr_entries').delete().eq('id', entryId).eq('work_date', existing.work_date)
    return pinRevision(existing.detachment_id == null ? del.is('detachment_id', null) : del.eq('detachment_id', existing.detachment_id), existing)
      .select('id, detachment_id, work_date')
  }
  const { data: deletedRows, error: deleteErr } = await retryWrite(async () => await buildDelete(), 'dtr-hand-delete')

  if (deleteErr) return { error: isDarOwnedError(deleteErr) ? darOwnedText(existing.work_date) : singleWriteErrorText(deleteErr) }
  if (!deletedRows || deletedRows.length === 0) return { error: 'This time record changed while you were deleting it. Reload and try again.' }

  // The delete committed; its AFTER DELETE trigger refreshed (or queued) the day's flags in the same transaction.
  revalidatePath(path)
  return { ok: true }
}
