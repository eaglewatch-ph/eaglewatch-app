import { chunkIds } from '@/lib/supabase/chunked-in'
import { buildSaNameMap } from './sa-name'

export type StoreDerived = { detachment_name: string | null; sa_name: string | null }

/** Shown as the SA when a chunk of the detachment / supervisor read failed, so a failed read never looks like "no SA assigned". */
export const SA_UNKNOWN = 'Unknown'

type ChunkReply<T> = { data: T[] | null; error?: { code?: string } | null; status?: number }

/** One read per chunk of ids (URL-safe, like `selectInChunks`) that REPORTS failed chunks instead of swallowing them: the rows of the
 *  chunks that worked, plus the ids of the chunks that did not (logged with a constant message, the chunk size and the error code). */
async function readChunks<T>(
  ids: string[],
  kind: string,
  run: (chunk: string[]) => PromiseLike<ChunkReply<T>>,
): Promise<{ rows: T[]; failed: Set<string> }> {
  const failed = new Set<string>()
  const parts = await Promise.all(chunkIds(ids).map(async (chunk) => {
    const res = await run(chunk)
    // An error-less status 0 reply is a network failure, not an empty chunk (same contract as fetchAllRows).
    if (res.error || res.status === 0) {
      console.error('[mcdo-derived] chunk read failed', { kind, count: chunk.length, code: res.error?.code })
      for (const id of chunk) failed.add(id)
      return []
    }
    return res.data ?? []
  }))
  return { rows: parts.flat(), failed }
}

// Resolve per-detachment display fields for a set of detachment ids. Batched
// in chunks of 50 so we never push 100+ uuids into a single .in() (Vercel URL
// truncation). Pass the server Supabase client. The page keeps loading when a
// chunk fails: the affected detachments show their SA as "Unknown" (and no
// detachment name) and the failure is logged, rather than a silently blank column.
export async function resolveDerivedForDetachments(
  supabase: any,
  detachmentIds: (string | null)[],
): Promise<Map<string, StoreDerived>> {
  const ids = Array.from(new Set(detachmentIds.filter((x): x is string => !!x)))
  if (ids.length === 0) return new Map()

  // Detachment name + sa_name_raw fallback.
  const det = await readChunks<{ id: string; name: string | null; sa_name_raw: string | null }>(
    ids, 'detachments',
    (chunk) => supabase.from('detachments').select('id, name, sa_name_raw').in('id', chunk),
  )
  // Supervisor SA names (joined to the employee name via the named FK).
  const sup = await readChunks<{ detachment_id: string; employees: { full_name: string | null } | null }>(
    ids, 'supervisors',
    (chunk) => supabase
      .from('detachment_supervisors')
      .select('detachment_id, employees!detachment_supervisors_employee_id_fkey(full_name)')
      .in('detachment_id', chunk),
  )

  const nameByDet = new Map<string, string | null>()
  const rawByDet = new Map<string, string | null>()
  for (const d of det.rows) { nameByDet.set(d.id, d.name); rawByDet.set(d.id, d.sa_name_raw) }

  const flatSup = sup.rows.map((s) => ({ detachment_id: s.detachment_id, full_name: s.employees?.full_name ?? null }))
  const saByDet = buildSaNameMap(flatSup, rawByDet)

  const out = new Map<string, StoreDerived>()
  for (const id of ids) {
    const unknown = det.failed.has(id) || sup.failed.has(id)
    out.set(id, { detachment_name: nameByDet.get(id) ?? null, sa_name: unknown ? SA_UNKNOWN : (saByDet.get(id) ?? null) })
  }
  return out
}
