// lib/soundoff/end-edit-window.ts
//
// #3342: a guard's own End of Duty is locked 30 minutes after filing. The database (edit_guard_soundoff_locked, 20270218100300) is the authority;
// this is its TypeScript twin, used for a fast early answer and for what the screens show. `endEditAccess` returns the status the RPC would give,
// in the RPC's precedence. The window is fixed: submitted_at + 30 minutes, no early close, no sliding.

export const END_EDIT_WINDOW_MINUTES = 30
export const END_EDIT_WINDOW_MS = END_EDIT_WINDOW_MINUTES * 60_000

export type EndEditRight = 'admin' | 'super-admin' | 'own-report' | 'own-site' | 'cover'

export type EndEditStatus =
  | 'ok'
  | 'own_record_locked' | 'end_locked' | 'end_report_linked' | 'end_store_required' | 'reason_required' | 'end_report_pending'

/** The instant the own edit window closes: the filing time (submitted_at, never changed by an edit) plus 30 minutes. */
export const endEditWindowEnd = (submittedAtMs: number): number => submittedAtMs + END_EDIT_WINDOW_MS

/** True while the guard may still change their own End: strictly before submitted_at + 30 minutes (closed AT 30:00, as the RPC's `clock_timestamp() >= ...`). */
export const isInsideEndEditWindow = (submittedAtMs: number, nowMs: number): boolean => nowMs < endEditWindowEnd(submittedAtMs)

export function endEditAccess(a: {
  right: EndEditRight
  /** Hours, shift, store or type of a row that is, or becomes, an End differs from the stored row (hours compared to 2 decimals). */
  material: boolean
  /** The actor's own employee record is the guard's (user_id or linked_user_ids). */
  ownsRecord: boolean
  submittedAtMs: number
  nowMs: number
  /** Reports linked to the End: none, only pending, or at least one decided. */
  linkedReports: 'none' | 'pending' | 'decided'
  /** The store (post) the End would have after the edit. */
  storeId: string | null
  /** A staff correction carries an edit_reason_code. */
  hasReason: boolean
}): EndEditStatus {
  if (!a.material) return 'ok'
  if (a.ownsRecord && a.right !== 'own-report') return 'own_record_locked'
  if (a.right === 'own-report') {
    if (!a.ownsRecord || !isInsideEndEditWindow(a.submittedAtMs, a.nowMs)) return 'end_locked'
    if (a.linkedReports !== 'none') return 'end_report_linked'
    if (a.storeId === null) return 'end_store_required'
    return 'ok'
  }
  if (!a.hasReason) return 'reason_required'
  if (a.linkedReports === 'pending') return 'end_report_pending'
  return 'ok'
}
