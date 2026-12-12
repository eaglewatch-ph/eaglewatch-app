// Open-loan counts per guard for the Borrowed Guards page (PR 4b, O22).
//
// A guard with two or more open loans cannot be returned with "Return now" (the database answers `other_open_loan`), so the page tells
// the admin BEFORE the click. The count is one bounded read: every open loan (any detachment: the page's ?det= filter must not hide a
// sibling) of the visible rows' guards, chunked (h12) and paged past the 1,000-row response ceiling with a unique tiebreak (h17/h18).
// The count is advisory: on a failed read the notice is simply left off (count 1) and the server stays the authority.
//
// Task 12: the same read also selects each loan's snapshot columns, and for a guard with exactly two open loans the page reads the guard's
// current status / store and the detachment names to decide whether the one-click "Cancel this loan" is provably safe
// (lib/movements/safe-cancel-loan.ts). Also advisory: gm_cancel_loan_safely re-checks the rule under the guard's locks.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { safeCancelPair, type GuardState, type OpenLoan } from '@/lib/movements/safe-cancel-loan'

/** One open loan as the database returns it (the columns the safe-cancel rule reads; `id` and `guard_id` also feed the count). */
export type OpenLoanRow = {
  id: string
  guard_id: string | null
  applied_to_status: boolean | null
  prior_status: string | null
  prior_detachment_id: string | null
  borrowed_to_detachment_id: string | null
}

/** What a row carries for the one-click "Cancel this loan" (Task 12): the loan to cancel and the two names its confirm text uses. */
export type SafeCancel = { movementId: string; atName: string | null; homeName: string | null }

/** Open loans per guard. A loan counted once even if an offset-paging overlap returned its row twice. */
export function countOpenLoansByGuard(rows: Array<Pick<OpenLoanRow, 'id' | 'guard_id'>>): Map<string, number> {
  const seen = new Set<string>()
  const counts = new Map<string, number>()
  for (const r of rows) {
    if (!r.guard_id || !r.id || seen.has(r.id)) continue
    seen.add(r.id)
    counts.set(r.guard_id, (counts.get(r.guard_id) ?? 0) + 1)
  }
  return counts
}

/** The count a row carries: a guard the read did not list, and a failed read (`null`), are 1, i.e. no notice. */
export function openLoanCountFor(counts: Map<string, number> | null, guardId: string): number {
  return counts?.get(guardId) ?? 1
}

/** Reads the open loans of `guardIds`. Never throws: a returned error and a rejection both give `null` (constant log line, no
 *  database text: h14). The page counts them per guard and feeds them to `loadSafeCancels`. */
export async function loadOpenLoanRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  guardIds: string[],
): Promise<OpenLoanRow[] | null> {
  if (guardIds.length === 0) return []
  try {
    return await selectAllInChunks<OpenLoanRow>(
      guardIds,
      (chunk) =>
        supabase
          .from('guard_movement_reports')
          .select('id, guard_id, applied_to_status, prior_status, prior_detachment_id, borrowed_to_detachment_id')
          .eq('movement_type', 'on_duty_borrowed')
          .eq('review_status', 'borrowed')
          .is('returned_at', null)
          .in('guard_id', chunk),
      { tiebreak: 'id' },
    )
  } catch {
    console.error('[borrowed] open-loan count read failed; the two-loans notice is left off')
    return null
  }
}

export function toOpenLoan(r: OpenLoanRow): OpenLoan | null {
  if (!r.id || !r.guard_id) return null
  return {
    id: r.id,
    guardId: r.guard_id,
    appliedToStatus: r.applied_to_status ?? null,
    priorStatus: r.prior_status ?? null,
    priorDetachmentId: r.prior_detachment_id ?? null,
    borrowedToDetachmentId: r.borrowed_to_detachment_id ?? null,
  }
}

/** The safe-cancel button per loan: applies `safeCancelPair` to each guard's open loans and the guard's current state. Keyed by the
 *  loan to cancel. A guard with no entry in `guards` (unread) gets no button. */
export function buildSafeCancels(
  rows: OpenLoanRow[],
  guards: Map<string, GuardState>,
  names: Map<string, string>,
): Map<string, SafeCancel> {
  const byGuard = new Map<string, OpenLoan[]>()
  for (const r of rows) {
    const l = toOpenLoan(r)
    if (!l) continue
    const list = byGuard.get(l.guardId)
    if (list) list.push(l)
    else byGuard.set(l.guardId, [l])
  }
  const out = new Map<string, SafeCancel>()
  for (const [guardId, loans] of byGuard) {
    const state = guards.get(guardId)
    if (!state) continue
    const pair = safeCancelPair(state, loans)
    if (!pair) continue
    const atId = pair.y.borrowedToDetachmentId ?? pair.y.priorDetachmentId
    const homeId = pair.y.priorDetachmentId
    out.set(pair.x.id, {
      movementId: pair.x.id,
      atName: (atId && names.get(atId)) || null,
      homeName: (homeId && names.get(homeId)) || null,
    })
  }
  return out
}

/** Reads the guards' current status / store (chunked, h12/h18). Throws on a failed read. */
export async function readGuardStates(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  guardIds: string[],
): Promise<Map<string, GuardState>> {
  const rows = await selectAllInChunks<{ id: string; status: string | null; detachment_id: string | null }>(
    guardIds,
    (chunk) => supabase.from('employees').select('id, status, detachment_id').in('id', chunk),
    { tiebreak: 'id' },
  )
  return new Map(rows.map((r) => [r.id, { status: r.status ?? null, detachmentId: r.detachment_id ?? null }]))
}

/** The open loans that can carry the button: guards with EXACTLY two. Then one read of those guards and one of the detachment names.
 *  Advisory like the count: a failed read gives an empty map (no button) and the database stays the authority. Never throws. */
export async function loadSafeCancels(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  rows: OpenLoanRow[],
): Promise<Map<string, SafeCancel>> {
  const perGuard = new Map<string, OpenLoanRow[]>()
  for (const r of rows) {
    if (!r.guard_id) continue
    const list = perGuard.get(r.guard_id)
    if (list) list.push(r)
    else perGuard.set(r.guard_id, [r])
  }
  const pairs = [...perGuard.entries()].filter(([, list]) => new Set(list.map((l) => l.id)).size === 2)
  if (pairs.length === 0) return new Map()
  const pairRows = pairs.flatMap(([, list]) => list)
  try {
    const guards = await readGuardStates(supabase, pairs.map(([id]) => id))
    const detIds = [
      ...new Set(pairRows.flatMap((r) => [r.prior_detachment_id, r.borrowed_to_detachment_id]).filter(Boolean) as string[]),
    ]
    const detRows = await selectAllInChunks<{ id: string; name: string | null }>(
      detIds,
      (chunk) => supabase.from('detachments').select('id, name').in('id', chunk),
      { tiebreak: 'id' },
    )
    const names = new Map<string, string>()
    for (const d of detRows) if (d.name) names.set(d.id, d.name)
    return buildSafeCancels(pairRows, guards, names)
  } catch {
    console.error('[borrowed] safe-cancel read failed; the cancel button is left off')
    return new Map()
  }
}

/** The guards' CURRENT employees.status, for the "Return now" confirm (it must not promise a restore for a guard who is no longer
 *  `borrowed`). Advisory like the count: a failed read gives an empty map (the confirm keeps its usual text) and the database stays the
 *  authority. Never throws; constant log line (h14). */
export async function loadGuardStatuses(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  guardIds: string[],
): Promise<Map<string, string | null>> {
  if (guardIds.length === 0) return new Map()
  try {
    const guards = await readGuardStates(supabase, guardIds)
    return new Map([...guards].map(([id, g]) => [id, g.status]))
  } catch {
    console.error('[borrowed] guard status read failed; the Return confirm keeps its usual text')
    return new Map()
  }
}

/** The guards' current status + store, for the Returned rows' "Review placement" shortcut. Advisory: a failed read gives an empty map (no
 *  shortcut) and never throws; constant log line (h14). */
export async function loadGuardStates(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  guardIds: string[],
): Promise<Map<string, GuardState>> {
  if (guardIds.length === 0) return new Map()
  try {
    return await readGuardStates(supabase, guardIds)
  } catch {
    console.error('[borrowed] guard state read failed; the Review placement shortcut is left off')
    return new Map()
  }
}
