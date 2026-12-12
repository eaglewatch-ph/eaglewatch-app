import 'server-only'
import type { CiStatsResult, CiStatsNow, CiStatsRow } from './types'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export async function fetchCiStats(supabase: Db, input: Record<string, unknown>): Promise<CiStatsResult> {
  // supabase-js resolves errors instead of throwing; the builder has no .catch().
  const { data, error, status } = await Promise.resolve(supabase.rpc('ci_stats', { p: input }))
  if (error) throw new Error(status === 0 ? 'Network error loading statistics' : `ci_stats: ${error.message}`)
  return data as CiStatsResult
}
/**
 * One tier of the statistics page: the same RPC, asked for a named subset of its top-level
 * keys (`p.keys`, migration 20260909120000). The result is a Partial because an
 * unrequested key is ABSENT from the object, never null -- that is what lets the client
 * merge tiers by key and know what it still owes.
 */
export async function fetchCiStatsKeys(supabase: Db, input: Record<string, unknown>): Promise<Partial<CiStatsResult>> {
  const { data, error, status } = await Promise.resolve(supabase.rpc('ci_stats', { p: input }))
  if (error) throw new Error(status === 0 ? 'Network error loading statistics' : `ci_stats: ${error.message}`)
  return data as Partial<CiStatsResult>
}
export async function fetchCiStatsNow(supabase: Db, input: Record<string, unknown>): Promise<CiStatsNow> {
  const { data, error, status } = await Promise.resolve(supabase.rpc('ci_stats_now', { p: input }))
  if (error) throw new Error(status === 0 ? 'Network error loading the board' : `ci_stats_now: ${error.message}`)
  return data as CiStatsNow
}
/** Keyset-pages public.ci_stats_rows until a short page comes back. */
export async function* iterateCiStatsRows(supabase: Db, input: Record<string, unknown>, pageSize = 1000): AsyncGenerator<CiStatsRow[]> {
  let after: string | null = null
  for (;;) {
    const { data, error } = await Promise.resolve(supabase.rpc('ci_stats_rows', { p: input, p_after: after, p_limit: pageSize }))
    if (error) throw new Error(`ci_stats_rows: ${error.message}`)
    const rows = (data ?? []) as CiStatsRow[]
    if (rows.length === 0) return
    yield rows
    if (rows.length < pageSize) return
    after = rows[rows.length - 1].id
  }
}
/** One keyset page of public.ci_stats_rows (max 200) for the detail panel. */
export async function fetchCiStatsRowsPage(supabase: Db, input: Record<string, unknown>, after: string | null, limit = 200): Promise<{ rows: CiStatsRow[]; hasMore: boolean }> {
  const { data, error } = await Promise.resolve(supabase.rpc('ci_stats_rows', { p: input, p_after: after, p_limit: limit }))
  if (error) throw new Error(`ci_stats_rows: ${error.message}`)
  const rows = (data ?? []) as CiStatsRow[]
  return { rows, hasMore: rows.length === limit }
}
