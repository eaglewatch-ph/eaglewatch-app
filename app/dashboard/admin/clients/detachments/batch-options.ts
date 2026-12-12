/**
 * Payroll-batch options for the store edit form (#2420). The page loads only ACTIVE batches, so a store whose
 * batch was later deactivated would show "Choose a batch…" and every save would be blocked (the select is
 * `required`). The edit page therefore also offers the store's current batch, flagged inactive.
 */
export type BatchOption = { id: string; batch_number: number | null; active?: boolean }

/** The id to fetch separately: the store's batch, only when it is set and missing from the active list. */
export function batchIdToFetch(activeBatches: BatchOption[], currentBatchId: string | null | undefined): string | null {
  if (!currentBatchId) return null
  return activeBatches.some((b) => b.id === currentBatchId) ? null : currentBatchId
}

/**
 * The active list plus the store's current batch (when it is not already listed), in batch order. When the lookup
 * found no row (failed read), the stored id is still offered (batch_number null) so the required select keeps its value.
 */
export function withCurrentBatch(
  activeBatches: BatchOption[],
  currentBatchId: string | null | undefined,
  currentBatch: BatchOption | null | undefined,
): BatchOption[] {
  if (!currentBatchId) return activeBatches
  if (activeBatches.some((b) => b.id === currentBatchId)) return activeBatches
  const option = currentBatch && currentBatch.id === currentBatchId
    ? currentBatch
    : { id: currentBatchId, batch_number: null }
  return [...activeBatches, option].sort((a, b) => (a.batch_number ?? Infinity) - (b.batch_number ?? Infinity))
}
