// lib/sa-territories/store-facts.ts
//
// Two facts per store for the Territories list: the last SA inspection and today's guard sound-offs. Both are read under
// the viewer's OWN session (never the admin client), so RLS decides what is seen: the admin tier gets every inspection, a
// plain SA only their own. An SA therefore gets facts for their own stores only, and nothing is sent for other stores
// (h23), or another SA's inspections would read as "never".
import 'server-only'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { TerritoryClientConfig, TerritoryClientKey } from './clients'
import { logReadFailure } from './load'
import type { ClassifiedStore, StoreFacts, TerritoryViewer } from './types'

/** Each client's two inspection tables: per-store (`store_id`) and detachment (`detachment_id`). */
const INSPECTION_TABLES: Record<TerritoryClientKey, { sp: string; det: string }> = {
  mcdo: { sp: 'sa_inspections_sp', det: 'sa_inspections_det' },
  planet_sports: { sp: 'sa_inspections_planet_sports_sp', det: 'sa_inspections_planet_sports_det' },
}

type Visit = { inspected_at: string }
type InspectionRow = { id: string; sp: Visit[] | null; det: Visit[] | null }

/** One row per store (so it never pages): the newest live visit of each of the two tables, embedded through its FK. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
async function readLastInspections(supabase: any, key: TerritoryClientKey, ids: string[], ownSaId: string | null) {
  const { sp, det } = INSPECTION_TABLES[key]
  const rows = await selectAllInChunks<InspectionRow>(ids, (chunk) => {
    let query = supabase
      .from('detachments')
      .select(`id, sp:${sp}!${sp}_store_id_fkey(inspected_at), det:${det}!${det}_detachment_id_fkey(inspected_at)`)
      .in('id', chunk)
    for (const embed of ['sp', 'det']) {
      query = query
        .is(`${embed}.deleted_at`, null)
        .order('inspected_at', { referencedTable: embed, ascending: false })
        .limit(1, { referencedTable: embed })
      // "Your last inspection": a viewer who is also a supervisor can read other people's visits.
      if (ownSaId !== null) query = query.eq(`${embed}.sa_id`, ownSaId)
    }
    return query
  })
  const byStore: Record<string, string> = {}
  for (const row of rows) {
    // Compared as instants: the two tables' strings need not share a format or an offset.
    const newest = [...(row.sp ?? []), ...(row.det ?? [])]
      .map((v) => v.inspected_at)
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0]
    if (newest) byStore[row.id] = newest
  }
  return { answered: new Set(rows.map((r) => r.id)), byStore }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
async function readSoundoffsToday(supabase: any, ids: string[], today: string): Promise<Record<string, number>> {
  const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
  const rows = await selectAllInChunks<{ id: string; detachment_id: string }>(ids, (chunk) =>
    supabase
      .from('guard_soundoffs')
      .select('id, detachment_id')
      .in('detachment_id', chunk)
      .is('deleted_at', null)
      .gte('submitted_at', gteUtc)
      .lte('submitted_at', lteUtc),
  )
  const byStore: Record<string, number> = {}
  for (const row of rows) byStore[row.detachment_id] = (byStore[row.detachment_id] ?? 0) + 1
  return byStore
}

/** Never rejects: the page hands the promise to the client, and a fact that could not load is `{ ok: false }`. */
export async function loadStoreFacts(
  client: TerritoryClientConfig,
  viewer: Pick<TerritoryViewer, 'isAdmin' | 'ownEmployeeId'>,
  stores: readonly ClassifiedStore[],
  /** Today's PHT date (YYYY-MM-DD). */
  today: string,
): Promise<StoreFacts> {
  const scope = viewer.isAdmin ? 'all' : 'own'
  const own = (c: ClassifiedStore) => c.assignee.kind === 'sa' && c.assignee.employeeId === viewer.ownEmployeeId
  const ids = (scope === 'all' ? stores : stores.filter(own)).map((c) => c.store.detachmentId)
  const failed = (stage: string) => (e: unknown) => {
    logReadFailure(stage, e)
    return null
  }
  let inspections: Awaited<ReturnType<typeof readLastInspections>> | null = null
  let soundoffs: Record<string, number> | null = null
  try {
    // First, so the request's cookies are read before the response starts streaming.
    const supabase = await createClient()
    ;[inspections, soundoffs] = await Promise.all([
      readLastInspections(supabase, client.key, ids, viewer.isAdmin ? null : viewer.ownEmployeeId).catch(failed('inspections')),
      readSoundoffsToday(supabase, ids, today).catch(failed('soundoffs')),
    ])
  } catch (e) {
    logReadFailure('store_facts', e)
  }
  return {
    scope,
    // A store the read did not return is unknown, not "never inspected".
    storeIds: inspections ? ids.filter((id) => inspections.answered.has(id)) : ids,
    lastInspection: inspections ? { ok: true, byStore: inspections.byStore } : { ok: false },
    soundoffsToday: soundoffs ? { ok: true, byStore: soundoffs } : { ok: false },
  }
}
