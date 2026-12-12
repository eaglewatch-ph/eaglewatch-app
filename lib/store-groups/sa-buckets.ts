import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { buildRawLabels, saLabelFor } from './sa-label'
import { DC_POSITION, indexGroupingRows } from '@/lib/deviations/sa-label'

/** Decision D6: every SA grouping uses the one SQL key (store_group_sa_key). TS never recomputes it,
 *  and the label rules live only in sa-label.ts (buildRawLabels / saLabelFor). */
export type SaKeyRow = { detachment_id: string; sa_key: string; sa_name_raw: string | null }

export type SaBucket = { saKey: string; saName: string }

export function buildSaBuckets(
  rows: ReadonlyArray<SaKeyRow>,
  saNameById: ReadonlyMap<string, string>,
): Map<string, SaBucket> {
  const rawLabels = buildRawLabels(rows)
  const out = new Map<string, SaBucket>()
  for (const r of rows) {
    out.set(r.detachment_id, { saKey: r.sa_key, saName: saLabelFor(r.sa_key, rawLabels, saNameById, 'Unassigned') })
  }
  return out
}

const RPC_CHUNK = 500 // one row per id, so each response stays under PostgREST's 1000-row cap

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadSaBuckets(supabase: any, detachmentIds: string[]): Promise<{
  buckets: Map<string, SaBucket>; error: string | null
}> {
  const rows: SaKeyRow[] = []
  for (let i = 0; i < detachmentIds.length; i += RPC_CHUNK) {
    const { data, error } = await supabase.rpc('store_group_sa_keys', { p_detachment_ids: detachmentIds.slice(i, i + RPC_CHUNK) })
    if (error) return { buckets: new Map(), error: error.message }
    rows.push(...((data ?? []) as SaKeyRow[]))
  }
  const empIds = [...new Set(rows.map((r) => r.sa_key).filter((k) => k !== 'unassigned' && !k.startsWith('raw:')))]
  const saNameById = new Map<string, string>()
  if (empIds.length) {
    // selectAllInChunks THROWS on a failed read. Degrade to the same { error } shape as the
    // RPC-error path, so a names outage shows the page's 'SA headings could not be loaded'
    // notice instead of crashing the whole report.
    try {
      const emps = await selectAllInChunks<{ id: string; full_name: string | null }>(empIds, (chunk) =>
        supabase.from('employees').select('id, full_name').in('id', chunk))
      for (const e of emps) saNameById.set(e.id, e.full_name ?? 'Unknown SA')
    } catch (e) {
      // fetchAllRows throws a FetchAllRowsError (real Error, PostgREST message); older mocks reject plain objects.
      const message = (e as { message?: unknown } | null)?.message
      return { buckets: new Map(), error: typeof message === 'string' ? message : String(e) }
    }
  }
  return { buckets: buildSaBuckets(rows, saNameById), error: null }
}

/**
 * The Detachment Commander heading for stores the SQL key leaves UNASSIGNED (owner decision
 * 2026-10-06: Inoza Tower has only a DC) — a display label below the one SA rule, never part of
 * it. Shared by the admin / SA loader and computeDeviationBlocks. The heading is a nicety: a
 * failed read (selectAllInChunks throws) must not take the whole report down, so log once and
 * return empty maps — every store then stays under its canonical key.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadDcHeadings(supabase: any, unassignedIds: string[]): Promise<{
  dcByDet: Map<string, string>; dcNameById: Map<string, string>
}> {
  try {
    const dcRows = await selectAllInChunks<{ detachment_id: string; employee_id: string; position: string | null }>(unassignedIds, (chunk) =>
      supabase.from('detachment_supervisors').select('id, detachment_id, employee_id, position')
        .eq('position', DC_POSITION)
        .in('detachment_id', chunk))
    const dcByDet = indexGroupingRows(dcRows).dcByDet
    const dcEmps = await selectAllInChunks<{ id: string; full_name: string | null }>([...new Set(dcByDet.values())], (chunk) =>
      supabase.from('employees').select('id, full_name').in('id', chunk))
    const dcNameById = new Map<string, string>()
    for (const e of dcEmps) {
      if (e.full_name) dcNameById.set(e.id, e.full_name)
    }
    return { dcByDet, dcNameById }
  } catch (e) {
    console.error('Detachment Commander headings could not be loaded; stores stay under their canonical SA key', e)
    return { dcByDet: new Map(), dcNameById: new Map() }
  }
}
