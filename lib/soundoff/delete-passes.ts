// lib/soundoff/delete-passes.ts
//
// The delete-side passes of the guard sound-off writers, used by the History actions
// (moved verbatim out of the 'use server' soundoff actions file, which cannot export them): the neighbour / served-store
// checks, the period lock a delete must clear, the reason a refused delete gives, and the caller's write identity.
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import type { PeriodLockState } from '@/lib/dtr-scope'
import { isAdminRole } from '@/lib/roles'
import { getOwnSiteDetachmentIds } from '@/lib/soundoff/own-site-scope'
import {
  resolveAnchor, deleteCellsToLock, lockStateForOperation, loadGuardStartEndRows, reanchoredCells, type StartEndRow,
} from '@/lib/soundoff/edit-lock'
import {
  soundoffWriteRight, actionWriteDeps, isStaffRoles, type WriteIdentity, type WriteRow,
} from '@/lib/soundoff/staff-write-access'
import { isServedOn, loadClosedPeriods } from '@/lib/detachments/served-on'

/** T-1951: judge the OTHER sound-offs of the guard whose anchored work date moves because `record` is deleted or changes type. */
export async function neighboursStillServed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  record: { id: string; guard_id: string; type: string; detachment_id: string | null; submitted_at: string },
  change: { type: string; detachmentId?: string | null } | 'delete',
  /** The neighbourhood the caller already judged (and the locked RPC pins); null = that read failed. Omitted = read it here. */
  preloaded?: StartEndRow[] | null,
): Promise<'ok' | 'not-served' | 'unreadable'> {
  // Every re-anchored neighbour is judged against ITS OWN store (detachmentNotServedOn reads that store): the record's own store says
  // nothing about them (an End may have been filed at a different, closed store than the Start it anchors to). A failed read fails closed.
  if (!hasAdminClient()) return 'unreadable'
  const rows = preloaded === undefined ? await loadGuardStartEndRows(createAdminClient(), record.guard_id, record.submitted_at) : preloaded
  if (!rows) return 'unreadable'
  const cells = reanchoredCells(rows, { id: record.id, type: record.type, submitted_at: record.submitted_at, detachment_id: record.detachment_id }, change)
  for (const c of cells) {
    const r = await detachmentNotServedOn(supabase, c.detachmentId, c.workDate)
    if (r !== 'served') return r
  }
  return 'ok'
}

// Date-aware twin of detachmentIsTerminated for the SA / admin correction writers. 'not-served' only for a TERMINATED store on a date
// it was not served (after its last day, inside a closed period of a reopened store, or an undated legacy close); an active store, a
// served date and a missing row are all 'served', exactly as the hard block treated them. `workDate` may be a resolver (null = the
// anchor could not be read) so the caller only pays for an anchor lookup when the target really is a terminated store.
// Fails CLOSED: any unreadable input (the store row, the anchor, the closures) is 'unreadable', never 'served'.
export async function detachmentNotServedOn(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string | null,
  workDate: string | (() => Promise<string | null>),
  /** filled with the store's last served day when the answer is 'not-served' (for the SA wording) */
  out?: { endDate: string | null },
): Promise<'served' | 'not-served' | 'unreadable'> {
  if (!detachmentId) return 'served'
  const { data, error } = await supabase
    .from('detachments')
    .select('status, end_date')
    .eq('id', detachmentId)
    .maybeSingle()
  if (error) return 'unreadable'
  if (data?.status !== 'terminated') return 'served'
  const date = typeof workDate === 'string' ? workDate : await workDate()
  if (!date) return 'unreadable'
  try {
    // loadClosedPeriods throws on a read error: a silently short list would serve a closed day.
    const closures = await loadClosedPeriods(supabase, [detachmentId])
    const served = isServedOn({ id: detachmentId, status: 'terminated', end_date: data.end_date ?? null }, date, closures)
    if (!served && out) out.endDate = data.end_date ?? null
    return served ? 'served' : 'not-served'
  } catch {
    return 'unreadable'
  }
}

// Non-admin period lock for a DELETE of a guard sound-off. A soft-delete
// re-derives the row's own anchored DTR cell AND every anchored cell of the
// guard's start/end rows within ±2 days (trigger
// rederive_dtr_from_soundoff_change), so every cell it can touch must be open —
// judged on the anchored PHT work date, never the UTC date of submitted_at.
// `client` MUST be the service role, used only AFTER the caller authorised the
// target: a guard's session client cannot see SA-filed rows (guard_soundoffs
// SELECT RLS) nor, reliably, detachments / payroll_periods, so lock reads through
// it would silently miss the anchoring Start or read a closed period as open.
// Returns the lock state: only 'open' lets the delete proceed.
export async function deleteLockState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  target: { id: string; guard_id: string; type: string; detachment_id: string | null; submitted_at: string },
  // The deps the write right was decided with: its anchor and neighbourhood reads are reused, not repeated.
  deps?: ReturnType<typeof actionWriteDeps>,
): Promise<PeriodLockState> {
  const anchor = deps ? await deps.anchorOf(target as WriteRow) : await resolveAnchor(client, target)
  const cells = anchor && (deps ? await deps.deleteCells(target as WriteRow, anchor) : await deleteCellsToLock(client, target, anchor))
  return lockStateForOperation(client, cells)
}

// Why a delete the caller holds no right for was refused, when they may EDIT the row at their own site (R1-F2 / R2-F1):
//   'other-site' a cell the soft-delete would rebuild sits at a site that is not theirs (safe to explain: they already see the row)
//   'unknown'    the neighbourhood could not be read (or the row is gone from it): retryable, never blamed on another site
//   null         no own-site edit right, or nothing explains it: the one fixed refusal (existence stays hidden)
// deps.deleteCells is memoised, so this costs no extra read.
export async function deleteRefusalReason(
  identity: WriteIdentity, row: WriteRow, deps: ReturnType<typeof actionWriteDeps>,
): Promise<'other-site' | 'unknown' | null> {
  if ((await soundoffWriteRight(identity, row, deps, 'edit')) !== 'own-site') return null
  let cells: Awaited<ReturnType<typeof deps.deleteCells>> = null
  try {
    const anchor = await deps.anchorOf(row)
    cells = anchor ? await deps.deleteCells(row, anchor) : null
  } catch {
    cells = null
  }
  if (cells === null) return 'unknown'
  const own = new Set(identity.ownSiteIds)
  return cells.some((c) => !own.has(c.detachmentId)) ? 'other-site' : null
}

// The caller's write identity for the staff-capable actions: ACTIVE roles only; the own-site set only for staff.
export async function loadWriteIdentity(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  active: boolean,
  roles: string[],
): Promise<WriteIdentity> {
  const staffScoped = active && !isAdminRole(roles) && isStaffRoles(roles)
  const ownSiteIds = staffScoped ? ((await getOwnSiteDetachmentIds(supabase, false)) ?? []) : []
  return { userId, active, roles, ownSiteIds }
}
