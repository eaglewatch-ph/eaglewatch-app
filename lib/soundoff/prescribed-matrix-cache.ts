// lib/soundoff/prescribed-matrix-cache.ts
// Server-side per-date cache in front of the prescribed_hours_matrix RPC.
//
// The matrix is the same for every caller: detachments + idof_entries are
// "authenticated read all" under RLS (any active user sees every row), and the
// function takes only a date. Yet it was being recomputed per request — once
// per guard sound-off page load and once per PickerCacheSeeder identity seed —
// and each evaluation walks every non-terminated detachment. Caching per
// (work_date) collapses that to one RPC per server instance per TTL window.
//
// Staleness bound: an IDOF edit (rare, admin-only) can take up to TTL to show
// up in the sound-off form's extension/undertime hint. The authoritative
// is_extension / is_undertime flags are set by the DTR trigger, which calls
// prescribed_hours_for_shift live — so a stale hint never corrupts data.
//
// Empty results are NOT cached: the matrix is only empty when the caller can't
// read the tables (logged-out edge, inactive account) or the RPC failed, and
// caching that would blank the hint for every user sharing the instance.
import 'server-only'

export interface PrescribedMatrixRow {
  detachment_id: string
  shift: string
  hours: number
}

const TTL_MS = 5 * 60 * 1000

const cache = new Map<string, { at: number; rows: PrescribedMatrixRow[] }>()

/** Fetch the per-(detachment, shift) prescribed-hours matrix for a PHT date,
 *  serving repeat calls within the TTL from memory. Takes any server Supabase
 *  client (typed or not — the generated types don't know this RPC yet). */
export async function getPrescribedHoursMatrix(
  supabase: unknown,
  workDate: string,
): Promise<PrescribedMatrixRow[]> {
  const now = Date.now()
  const hit = cache.get(workDate)
  if (hit && now - hit.at < TTL_MS) return hit.rows

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any).rpc('prescribed_hours_matrix', { p_work_date: workDate })
  const rows = (data ?? []) as PrescribedMatrixRow[]
  if (rows.length > 0) {
    for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k)
    cache.set(workDate, { at: now, rows })
  }
  return rows
}

/** One CLOSED store's baselines: the matrix leaves terminated stores out, but an End there (of a duty started before it closed) is
 *  still judged on prescribed_hours_for_shift by the action and the database. A failed read is null: no hint, like an empty matrix. */
export async function getStorePrescribedHours(
  supabase: unknown,
  detachmentId: string,
  workDate: string,
): Promise<{ prescribed_ds: number | null; prescribed_ns: number | null }> {
  const read = async (shift: 'DS' | 'NS') => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('prescribed_hours_for_shift', {
      p_detachment_id: detachmentId, p_work_date: workDate, p_shift: shift,
    })
    return error || data === null || data === undefined ? null : Number(data)
  }
  const [prescribed_ds, prescribed_ns] = await Promise.all([read('DS'), read('NS')])
  return { prescribed_ds, prescribed_ns }
}
