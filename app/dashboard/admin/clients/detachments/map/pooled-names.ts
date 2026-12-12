import 'server-only'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type PooledNameRow = {
  id: string
  name: string
  health: string | null
  pooled_into_detachment_id: string | null
  pooled_into_name: string | null
}

/**
 * Fill `pooled_into_name` on every 'pooled' map row (a sub: its verdict sits on its main). The name comes from the
 * rows already loaded when the main is among them; mains filtered out of the set (client / search / preset) are
 * read once, chunked. Only health === 'pooled' rows are touched: a non-pooled row may carry a stale
 * pooled_into_detachment_id after a code revert, and it is ignored.
 *
 * Like fillCommanderContacts this is an internal enrichment step with no gate of its own (it is not a 'use server'
 * export); its callers are the gated map actions. A failed read rejects rather than rendering a nameless sub.
 * Mutates in place.
 */
export async function fillPooledNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  rows: PooledNameRow[],
): Promise<void> {
  const pooled = rows.filter((r) => r.health === 'pooled' && r.pooled_into_detachment_id)
  if (pooled.length === 0) return
  const names = new Map<string, string>(rows.map((r) => [r.id, r.name]))
  const missing = Array.from(new Set(
    pooled.map((r) => r.pooled_into_detachment_id as string).filter((id) => !names.has(id)),
  ))
  if (missing.length > 0) {
    const mains = await selectAllInChunks<{ id: string; name: string }>(missing, (chunk) =>
      supabase.from('detachments').select('id, name').in('id', chunk))
    for (const m of mains) names.set(m.id, m.name)
  }
  for (const r of pooled) r.pooled_into_name = names.get(r.pooled_into_detachment_id as string) ?? null
}
