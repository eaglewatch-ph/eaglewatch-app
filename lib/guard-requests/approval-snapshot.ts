// lib/guard-requests/approval-snapshot.ts
//
// The values of a guard request an admin SAW before approving (or a filer READ before revising): the raw start_date, end_date and reason
// columns. guard_request_transition compares them under the row lock and refuses the write when any changed (request_changed), so an
// approval never lands on dates / a reason the admin did not see. The values are RAW database values, never display-normalised ones
// ('' stays '', a null end_date stays null); the SQL also treats '' and NULL reason as the same "no reason".
//
// Pure and client-safe: no server imports (the queue / dialog / dispatch hook build snapshots in the browser, the actions validate them).

export type ApprovalSnapshot = {
  start_date: string
  end_date: string | null
  reason: string | null
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const KEYS = ['start_date', 'end_date', 'reason'] as const

/** The snapshot of a raw request row (or any object carrying the three raw columns). */
export function approvalSnapshotOf(row: { start_date: string; end_date?: string | null; reason?: string | null }): ApprovalSnapshot {
  return { start_date: row.start_date, end_date: row.end_date ?? null, reason: row.reason ?? null }
}

/** Runtime check of a snapshot that crossed the server-action boundary: an object with EXACTLY the three keys, strings or null, a real
 *  start_date and YYYY-MM-DD dates. Returns a clean copy, or null when anything is off (the action then refuses). */
export function parseApprovalSnapshot(value: unknown): ApprovalSnapshot | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  const keys = Object.keys(o)
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.prototype.hasOwnProperty.call(o, k))) return null
  const { start_date, end_date, reason } = o
  if (typeof start_date !== 'string' || !DATE_RE.test(start_date)) return null
  if (end_date !== null && (typeof end_date !== 'string' || !DATE_RE.test(end_date))) return null
  if (reason !== null && typeof reason !== 'string') return null
  return { start_date, end_date: end_date as string | null, reason: reason as string | null }
}

export const SNAPSHOT_MISSING_MESSAGE = 'Refresh and select again — this request needs to be reloaded before it can be approved.'
