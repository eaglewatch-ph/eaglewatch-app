// lib/employees/bulk-undo-rows.ts
//
// Server-side core shared by the four bulk-undo server actions (closed-store-active-guards, guards-terminated-detachment, misfiled-guards, the
// employees list). Each action keeps its OWN authorization gates and token parse (h13); this runs the rows API
// `bulk_undo_guard_movement_rows`, maps its failures to fixed text (h34), and writes the audit trail.
//
// The rows API is SECURITY INVOKER and writes no audit_log, so this records (1) the usual bulk-undo event and (2) one
// `guard_movement.store_closed_unassigned` event per row the "Undo without a store" confirm undid with no store.
// The legacy integer `bulk_undo_guard_movement` raises P0001 on a closed-store row: nothing calls it any more.
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { normalizeLicenceReason } from '@/lib/movements/licence-gate'
import { bulkRpcFailureMessage, summarizeUndoRows, UNDO_KEPT_GUARDS_CAP, type BulkUndoOutcome, type UndoKeptGuard, type UndoRow } from '@/lib/employees/bulk-movements'

// Same string as AUDIT_ACTIONS.movement.store_closed_unassigned (pinned by bulk-undo-rows-audit-action.test.ts); a literal so
// the many test files that mock '@/lib/audit-log' with a partial AUDIT_ACTIONS still load this module.
export const STORE_CLOSED_UNASSIGNED_AUDIT_ACTION = 'guard_movement.store_closed_unassigned'

export type UndoToken = { movementIds: string[]; episodeIds: (string | null)[] }

/** Parse the apply/undo token. null = malformed. */
export function parseUndoToken(token: string): UndoToken | null {
  try {
    const parsed = JSON.parse(token)
    if (!parsed || !Array.isArray(parsed.movementIds) || !Array.isArray(parsed.episodeIds)) return null
    return { movementIds: parsed.movementIds, episodeIds: parsed.episodeIds }
  } catch {
    return null
  }
}

type Args = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  token: UndoToken
  /** true ONLY from an "Undo without a store" confirm action. */
  unassignIfStoreClosed: boolean
  /** ONE batch-level licence override reason (a Deployment editor re-running the rows an earlier call skipped as `licence_blocked`). Sent only
   *  when present; the database decides per row whether it counts. */
  licenceOverrideReason?: string
  /** Log slug for the failure line (the page the undo came from). */
  logSource: string
  /** Extra audit metadata, e.g. { source: 'closed-store-offboarding' }. */
  auditMeta?: Record<string, unknown>
}

export async function runBulkUndoRows({ supabase, token, unassignIfStoreClosed, licenceOverrideReason, logSource, auditMeta }: Args): Promise<BulkUndoOutcome> {
  const { data, error } = await supabase.rpc('bulk_undo_guard_movement_rows', {
    p_movement_ids: token.movementIds,
    p_episode_ids: token.episodeIds,
    p_unassign_if_store_closed: unassignIfStoreClosed,
    ...(normalizeLicenceReason(licenceOverrideReason) ? { p_licence_override_reason: normalizeLicenceReason(licenceOverrideReason) } : {}),
  })
  if (error) {
    // 55P03 (a store held past the bounded wait; nothing undone) and 55000 (a movement changed mid-call) raise out of the call: fixed text only.
    console.error('[bulk-undo-movement] rpc failed', { source: logSource, code: error.code, error })
    return { ok: false, error: bulkRpcFailureMessage('undo', error.code) }
  }

  const rows = (Array.isArray(data) ? data : []) as UndoRow[]
  const { undone, keptClosed, licenceBlocked, keptMovedOn, keptReasons, keptRows, unassigned } = summarizeUndoRows(rows, token.movementIds, token.episodeIds)

  const keptGuards = await nameKeptGuards(supabase, keptRows.slice(0, UNDO_KEPT_GUARDS_CAP), logSource)

  await logAuditEvent({
    action: AUDIT_ACTIONS.movement.bulk_apply_undo,
    resourceType: 'guard_movement_report',
    metadata: {
      ...auditMeta,
      reverted: undone,
      movement_ids: token.movementIds,
      ...(keptClosed.movementIds.length > 0 ? { kept_store_closed: keptClosed.movementIds.length } : {}),
      ...(licenceBlocked.movementIds.length > 0 ? { kept_licence_blocked: licenceBlocked.movementIds.length } : {}),
      ...(keptMovedOn.length > 0 ? { kept_guard_moved: keptMovedOn.length } : {}),
    },
  })
  for (const u of unassigned) {
    await logAuditEvent({
      action: STORE_CLOSED_UNASSIGNED_AUDIT_ACTION,
      resourceType: 'guard_movement_report',
      metadata: { ...auditMeta, movement_id: u.movementId, guard_id: u.guardId, closed_store_id: u.closedStoreId },
    })
  }

  return {
    ok: true,
    undone,
    ...(unassigned.length > 0 ? { unassigned: unassigned.length } : {}),
    ...(keptClosed.movementIds.length > 0
      ? { keptClosed: { token: JSON.stringify(keptClosed), count: keptClosed.movementIds.length } }
      : {}),
    ...(licenceBlocked.movementIds.length > 0
      ? { licenceBlocked: { token: JSON.stringify(licenceBlocked), count: licenceBlocked.movementIds.length } }
      : {}),
    ...(keptMovedOn.length > 0 ? { keptMovedOn: keptMovedOn.length } : {}),
    ...(Object.keys(keptReasons).length > 0 ? { keptReasons } : {}),
    ...(keptGuards.length > 0 ? { keptGuards } : {}),
  }
}

/** Pairs each skipped row's guard with its display name (#251). Only the few rows the toast lists are looked up (one `.in` of at most UNDO_KEPT_GUARDS_CAP ids);
 *  a failed lookup leaves the names null: the skip itself is still reported and the undo never fails over a name. */
async function nameKeptGuards(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  rows: { guardId: string | null; reason: UndoKeptGuard['reason'] }[],
  logSource: string,
): Promise<UndoKeptGuard[]> {
  if (rows.length === 0) return []
  const ids = [...new Set(rows.flatMap((r) => (r.guardId ? [r.guardId] : [])))]
  const names = new Map<string, string>()
  if (ids.length > 0) {
    try {
      const { data, error } = await supabase.from('employees').select('id, full_name').in('id', ids)
      if (error) console.error('[bulk-undo-movement] guard name lookup failed', { source: logSource, code: error.code })
      else for (const e of (data ?? []) as { id: string; full_name: string | null }[]) if (e.full_name) names.set(e.id, e.full_name)
    } catch (e) {
      console.error('[bulk-undo-movement] guard name lookup failed', { source: logSource, error: e })
    }
  }
  return rows.map((r) => ({ guardId: r.guardId, name: (r.guardId && names.get(r.guardId)) || null, reason: r.reason }))
}
