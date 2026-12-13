/**
 * A FLAGGED report is still the record a New Guards / Out Guards row shows, so the "report waiting for review" lookup used to skip that
 * guard altogether, and a newer report filed after the flagged one (still pending) never got its link. Returns the pending report to
 * attach to a row that already shows `shown`: only when `shown` is flagged and the pending one was filed AFTER it. An acknowledged or
 * approved record keeps its row as it is, and a pending report older than the flagged one belongs to the history, not the row.
 */
export function newerPendingForRecord<P extends { created_at: string | null }>(
  shown: { review_status: string; created_at: string | null } | undefined,
  pending: P | undefined,
): P | null {
  if (!shown || !pending || shown.review_status !== 'flagged') return null
  const shownAt = shown.created_at ? Date.parse(shown.created_at) : NaN
  const pendingAt = pending.created_at ? Date.parse(pending.created_at) : NaN
  return Number.isFinite(shownAt) && Number.isFinite(pendingAt) && pendingAt > shownAt ? pending : null
}
