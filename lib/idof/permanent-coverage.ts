// lib/idof/permanent-coverage.ts
// Which stores a PERMANENT IDOF row covers, date-free (CLAUDE.md invariant #3, idofCoversStore). For a reader whose
// IDOF read is date-filtered or column-limited, so it cannot call idofCoversStore on the rows it has: it passes
// `loadPermanentCoverage(...).has(id)` as the `covered` argument of countLedgerForStore.
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const COUNT_COLUMNS = DOW.flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`])

/** Ids (of `ids`) that carry ANY permanent idof_entries row with a per-day count > 0, any dates. Chunked
 *  (selectAllInChunks), selecting detachment_id + the 14 *_ds_count/*_ns_count columns where post_type = 'permanent';
 *  filters counts in TS. Throws on .error. */
export async function loadPermanentCoverage(sb: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const covered = new Set<string>()
  if (ids.length === 0) return covered
  const rows = await selectAllInChunks<Record<string, number | string | null>>(
    [...new Set(ids)],
    (chunk) => sb.from('idof_entries').select(['id', 'detachment_id', ...COUNT_COLUMNS].join(',')).eq('post_type', 'permanent').in('detachment_id', chunk),
  )
  for (const r of rows) {
    if (COUNT_COLUMNS.some((k) => Number(r[k] ?? 0) > 0)) covered.add(String(r.detachment_id))
  }
  return covered
}
