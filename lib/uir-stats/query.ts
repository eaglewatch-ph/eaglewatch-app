import 'server-only'
import type { UirStatsResult } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export async function fetchUirStats(supabase: Db, rpcInput: Record<string, unknown>): Promise<UirStatsResult> {
  // supabase-js resolves errors instead of throwing; the builder has no .catch().
  const { data, error, status } = await Promise.resolve(supabase.rpc('uir_stats', { p: rpcInput }))
  if (error) throw new Error(status === 0 ? 'Network error loading statistics' : `uir_stats: ${error.message}`)
  return data as UirStatsResult
}

/**
 * One tier of the statistics page: the same RPC, asked for a named subset of its
 * top-level keys (`p.keys`, migration 20260909110000). The result is a Partial because
 * an unrequested key is ABSENT from the object, never null — that is what lets the
 * client merge tiers by key and know, without a separate flag, what it still owes.
 */
export async function fetchUirStatsKeys(supabase: Db, rpcInput: Record<string, unknown>): Promise<Partial<UirStatsResult>> {
  const { data, error, status } = await Promise.resolve(supabase.rpc('uir_stats', { p: rpcInput }))
  if (error) throw new Error(status === 0 ? 'Network error loading statistics' : `uir_stats: ${error.message}`)
  return data as Partial<UirStatsResult>
}

export type UirStatsRow = Record<string, unknown> & { id: string }

/** Keyset-pages public.uir_stats_rows until a short page comes back. */
export async function* iterateUirStatsRows(supabase: Db, rpcInput: Record<string, unknown>, pageSize = 1000): AsyncGenerator<UirStatsRow[]> {
  let after: string | null = null
  for (;;) {
    const { data, error } = await Promise.resolve(
      supabase.rpc('uir_stats_rows', { p: rpcInput, p_after: after, p_limit: pageSize }),
    )
    if (error) throw new Error(`uir_stats_rows: ${error.message}`)
    const rows = (data ?? []) as UirStatsRow[]
    if (rows.length === 0) return
    yield rows
    if (rows.length < pageSize) return
    after = rows[rows.length - 1].id
  }
}

/** One keyset page of public.uir_stats_rows (max 200) for the detail panel. */
export async function fetchUirStatsRowsPage(supabase: Db, rpcInput: Record<string, unknown>, after: string | null, limit = 200): Promise<{ rows: UirStatsRow[]; hasMore: boolean }> {
  const { data, error } = await Promise.resolve(supabase.rpc('uir_stats_rows', { p: rpcInput, p_after: after, p_limit: limit }))
  if (error) throw new Error(`uir_stats_rows: ${error.message}`)
  const rows = (data ?? []) as UirStatsRow[]
  return { rows, hasMore: rows.length === limit }
}
