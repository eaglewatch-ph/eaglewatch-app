// Duty hours per store, date and shift for Manhour Deviation: one manhour_shift_cells call, one jsonb value, so
// PostgREST's 1000-row cap does not apply and the ids travel in the POST body.
import type { ShiftCell } from '@/lib/deviations/shift-hours'

/** A failed call is thrown, never read as zero hours. A store with no duty has no entry. */
export async function loadShiftCells(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[],
  periodStart: string,
  periodEnd: string,
): Promise<Map<string, ShiftCell[]>> {
  const { data, error, status } = await supabase.rpc('manhour_shift_cells', {
    p_detachment_ids: detachmentIds,
    p_period_start:   periodStart,
    p_period_end:     periodEnd,
  })
  if (error) throw new Error(`manhour_shift_cells failed: ${error.message}`)
  // A network failure can resolve as { data: null, error: null, status: 0 } (same contract as fetchAllRows).
  if (status === 0 || data == null) throw new Error('manhour_shift_cells failed: no reply from the server')
  return new Map(Object.entries(data as Record<string, ShiftCell[]>))
}
