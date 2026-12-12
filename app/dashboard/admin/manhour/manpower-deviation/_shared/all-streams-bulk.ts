// app/dashboard/admin/manhour/manpower-deviation/_shared/all-streams-bulk.ts
//
// Settles AllStreamsDashboard's cross-stream bulk review: one bulk action per
// stream (extensions / undertime / unmanned), run in parallel. The bulk actions
// no longer revalidatePath() — one render per click — so the dashboard must
// refresh whenever ANY stream that actually ran succeeded, even when another
// failed (those rows changed). An unselected stream resolves {} without
// running, so `ran` (rows sent per stream, same order) keeps it from counting.
// A `stale: true` refusal (rows someone else already decided; nothing written) also refreshes, so the list repaints instead of asking the
// user to refresh by hand.

export function settleAllStreamsBulk(
  results: ReadonlyArray<{ error?: string; stale?: true }>,
  ran: ReadonlyArray<number>,
): { error: string | null; refresh: boolean } {
  const firstError = results.find((r) => r.error)?.error ?? null
  const refresh = results.some((r, i) => (ran[i] ?? 0) > 0 && (!r.error || r.stale === true))
  return { error: firstError, refresh }
}
