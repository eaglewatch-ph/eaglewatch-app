// The leave duration (days) the back-to-duty discipline count uses: both ends present -> max(1, whole days between them), else 0 (unknown).
// SQL twin: _gm_rbtd_discipline (migration 20270128150000_gm_submit_movement.sql); pinned by the shared case table in __tests__/file-input-columns.test.ts.
export function rbtdLeaveDurationDays(start: string | null | undefined, end: string | null | undefined): number {
  if (!start || !end) return 0
  const ms = new Date(String(end)).getTime() - new Date(String(start)).getTime()
  return Math.max(1, Math.ceil(ms / (1000 * 60 * 60 * 24)))
}
