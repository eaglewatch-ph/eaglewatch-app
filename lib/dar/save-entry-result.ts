// lib/dar/save-entry-result.ts
//
// The one row dar_save_entry_locked returns, and how it becomes a
// SaveDarEntryResult.
//
// This lives here rather than inline in lib/dar/save-entry.ts because it is
// where a conflict is now RECOGNISED. Until 2026-09-11 a conflict arrived as a
// thrown 40001 and was impossible to miss; it now arrives as an ordinary
// column on a successful response, so a mis-read `conflict` flag would look
// exactly like a clean save and would silently overwrite another supervisor's
// edit. That decision gets tests, on the same reasoning that put sameFields in
// entry-snapshot.ts (see PR #1102).
//
// Client-safe, like entry-snapshot.ts: no server-only imports, so the
// dependency runs server action → this module and never the reverse.

import type { FieldSnapshot } from '@/lib/dar/entry-snapshot'
import type { HeldGuard } from '@/lib/dar/closed-hold-text'

/** The row as the server currently holds it, plus the lock to re-arm from. */
export type DarEntrySnapshot = FieldSnapshot & { updatedAt: string }

export type SaveDarEntryResult =
  // `held`: the save went through, but a guard on it is held for the office (their time belongs to a site whose payroll for the day is closed).
  | { ok: true; updatedAt: string; isLate: boolean; held?: HeldGuard[] }
  | { ok?: false; error: string; conflict?: boolean; current?: DarEntrySnapshot }

/**
 * One row of `dar_save_entry_locked`'s RETURNS TABLE, as PostgREST serialises
 * it. Every field is optional/unknown on purpose — this is wire data, and the
 * generated Database type is stale for this function.
 */
export type DarSaveRpcRow = {
  updated_at?: string | null
  conflict?: boolean | null
  guard_id?: string | null
  status_code?: string | null
  time_in?: string | null
  time_out?: string | null
  unmanned_reason?: string | null
}

/**
 * supabase-js hands back an array for a RETURNS TABLE function, but a bare
 * object when the shape collapses to a scalar. Tolerate both rather than
 * assuming, which is what the pre-change code did for `updated_at`.
 */
export function firstRow(data: unknown): DarSaveRpcRow | null {
  if (Array.isArray(data)) return (data[0] as DarSaveRpcRow | undefined) ?? null
  if (data && typeof data === 'object') return data as DarSaveRpcRow
  return null
}

export function toSnapshot(row: DarSaveRpcRow): DarEntrySnapshot | null {
  // No lock value means nothing to re-arm from, so there is no usable snapshot
  // even if the other fields came through.
  if (!row.updated_at) return null
  return {
    updatedAt: row.updated_at,
    guardId: row.guard_id ?? null,
    statusCode: row.status_code ?? '',
    timeIn: row.time_in ?? null,
    timeOut: row.time_out ?? null,
    unmannedReason: row.unmanned_reason ?? null,
  }
}

/** Shown when the RPC answered in a shape we cannot read. Deliberately says
 *  nothing was saved, because nothing was — and says it as a sentence rather
 *  than as an internal invariant (invariant #7). */
const NOT_SAVED = 'Could not save this post. Reload the page and try again.'

/**
 * Map the RPC's single row onto the action's result.
 *
 * The conflict test is `conflict === true`, deliberately strict. A missing or
 * null column (an older function still deployed, a truncated response) must NOT
 * read as "no conflict" by accident and must not read as a conflict either —
 * it falls through to the `updated_at` check below, which is the one thing that
 * has always had to be present for a save to count as successful. Treating
 * absent-as-clean is the failure mode that would overwrite somebody's edit.
 */
export function resultFromRpcRow(data: unknown, isLate: boolean): SaveDarEntryResult {
  const row = firstRow(data)
  // Invariant #7: what reaches the card is a sentence. The developer-facing
  // detail goes to the server log, where it is actually useful.
  if (!row) {
    console.error('[saveDarEntry] dar_save_entry_locked returned no row', { data })
    return { error: NOT_SAVED }
  }

  if (row.conflict === true) {
    const current = toSnapshot(row)
    // A conflict with no readable snapshot: keep the old advice rather than
    // inventing a lock value the caller would then save against.
    if (!current) return { error: 'Another user updated this row. Please reload.', conflict: true }
    return { error: 'Another user updated this row.', conflict: true, current }
  }

  if (!row.updated_at) {
    console.error('[saveDarEntry] dar_save_entry_locked returned no updated_at', { row })
    return { error: NOT_SAVED }
  }
  return { ok: true, updatedAt: row.updated_at, isLate }
}
