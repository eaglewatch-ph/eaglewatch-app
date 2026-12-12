// Reply reader for the atomic "put the guard back after a request revert" RPCs of the closed-store guard (#1778):
//   gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, ..._given, ..._flag) -> {"status":"restored" | "guard_out"}
//   gm_revert_request_bound(...)  (the guard request's restore; the guard and store come from the request itself, #2900 PR 4)
//                                                                                         -> the same replies, plus {"status":"conflict","reason":"request_state"}
//                                                                                            (read by lib/guard-requests/status-transitions.ts before it gets here)
//                                                                                            and {"status":"conflict","reason":"link_unproven" | "link_ambiguous"} (nothing written)
// plus, for both, {"status":"conflict","reason":"store_closed", detachment_id, detachment_name, end_date} (nothing written) and
// `store_closed_unassigned: <uuid>` on a done reply when the admin's confirm was honored, and (gm_revert_request_bound) `restored_status`: the status the undo wrote.
// gm_return_borrowed's reply (also "returned" / "already_returned" / "not_borrowed", plus PR 4b's "stamped" / "other_open_loan") has its
// own reader, lib/movements/return-borrowed.ts, so no second parser reads that JSON. Error precedence is the file-movement
// mapper's (classifyRpcError): the CODE before the HTTP status, status 0 never trusted, anything unrecognisable `unknown`
// (it may have committed). Callers choose their own user text from the kind and log only the constant + code (h14).

import { parseClosedStoreReply, type ClosedStoreInfo } from '@/lib/movements/closed-store'
import { classifyRpcError, type RpcError } from '@/lib/movements/file-movement'
import { isLicenceBlockError, parseLicenceConflict, type LicenceBlockInfo } from '@/lib/movements/licence-gate'

export type RestoreOutcome =
  /** The status (and store) were restored. `unassigned` = the closed store the guard was taken off (admin's confirm honored).
   *  `movementKept` = the request's materialized movement could NOT be deleted (an AWOL case or an arrival escalation still points at it, R1-F1): the revert
   *  committed and the movement is still on the list. `released` = the linked movement was already dead (cancelled / withdrawn / never applied, `movement_released`):
   *  the request changed and the link was cleared, but NO restore happened (the guard was left as it is). */
  | { kind: 'done'; unassigned: string | null; movementKept?: boolean; restoredStatus?: string; released?: true }
  /** The guard is permanently out (resigned, dismissed ...): nothing was written to the guard; they are never revived to on_duty. */
  | { kind: 'guard_out' }
  | ({ kind: 'store_closed' } & ClosedStoreInfo)
  /** The person's security licence is expired / missing and the restore cannot be proven (the `licence_unprovable` reply of
   *  gm_revert_request_bound, nothing written, the request keeps its status), or a raised EWL01 (the safety net: `info` null). A
   *  Deployment editor (`info.canOverride`) may retry with a reason (O8). */
  | { kind: 'licence'; info: LicenceBlockInfo | null }
  /** gm_revert_request_bound could not prove the request's linked movement belongs to this request (`link_unproven`, or `link_ambiguous`: two
   *  movements fit): nothing was written, the request keeps its status. Only a super admin can confirm the link. */
  | { kind: 'link_unproven' }
  | { kind: 'busy'; code: string }
  | { kind: 'refused'; code: string }
  | { kind: 'unknown'; code: string | null }

export function mapRestoreReply(reply: { data: unknown; error: RpcError | null | undefined; status: number | null | undefined }): RestoreOutcome {
  if (reply.error) {
    // 55000 (object_not_in_prerequisite_state: the locked request / subject changed during the call) is raised before anything is written, and
    // PostgREST answers it as a 5xx, which classifyRpcError reads as `unknown`: whatever the HTTP status, it is a refusal (R1-F1). Never with status 0.
    if (reply.error.code === '55000' && reply.status !== 0) return { kind: 'refused', code: '55000' }
    const c = classifyRpcError({ error: reply.error, status: reply.status })
    if (c.kind === 'busy') return { kind: 'busy', code: c.code }
    if (c.kind === 'rejected') return isLicenceBlockError(reply.error) ? { kind: 'licence', info: null } : { kind: 'refused', code: c.code }
    return { kind: 'unknown', code: c.code }
  }
  if (reply.status === 0) return { kind: 'unknown', code: null }
  const d = reply.data
  if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
    const r = d as Record<string, unknown>
    if (r.status === 'restored') {
      const u = r.store_closed_unassigned
      const rs = r.restored_status
      return {
        kind: 'done', unassigned: typeof u === 'string' && u.length > 0 ? u : null, movementKept: typeof r.movement_kept === 'string' && r.movement_kept.length > 0,
        ...(typeof rs === 'string' && rs.length > 0 ? { restoredStatus: rs } : {}),
        ...(typeof r.movement_released === 'string' && r.movement_released.length > 0 ? { released: true as const } : {}),
      }
    }
    if (r.status === 'guard_out') return { kind: 'guard_out' }
    if (r.status === 'conflict' && r.reason === 'store_closed') return { kind: 'store_closed', ...parseClosedStoreReply(r) }
    if (r.status === 'conflict' && (r.reason === 'link_unproven' || r.reason === 'link_ambiguous')) return { kind: 'link_unproven' }
    if (r.status === 'conflict' && r.reason === 'licence_unprovable') {
      const lic = parseLicenceConflict(r)
      if (lic) return { kind: 'licence', info: lic.info }
    }
  }
  return { kind: 'unknown', code: null }
}
