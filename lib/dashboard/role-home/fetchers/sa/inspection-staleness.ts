import { selectInChunks } from '@/lib/supabase/chunked-in'

export type StaleEntity = { id: string; name: string; lastIso: string | null; daysSince: number | null }

/** Pure: from a universe of entities + their last-inspection timestamps, flag
 *  those never inspected or last inspected ≥ thresholdDays ago. Sorted stalest-first
 *  (nulls = never inspected = on top). */
export function deriveStaleEntities(
  entities: { id: string; name: string }[],
  lastByEntity: Record<string, string | null>,
  nowMs: number,
  thresholdDays: number,
): StaleEntity[] {
  const out: StaleEntity[] = []
  for (const e of entities) {
    const last = lastByEntity[e.id] ?? null
    const daysSince = last ? Math.floor((nowMs - new Date(last).getTime()) / 86_400_000) : null
    if (daysSince === null || daysSince >= thresholdDays) {
      out.push({ id: e.id, name: e.name, lastIso: last, daysSince })
    }
  }
  // Sort stalest-first: null (never) > large daysSince > small daysSince
  return out.sort((a, b) => (b.daysSince ?? Infinity) - (a.daysSince ?? Infinity))
}

/**
 * Reader: for each store entity, find the latest inspection instant across all 4
 * inspection tables and flag those never inspected or last inspected >=
 * thresholdDays ago.
 *
 * "Inspected" = the visit, not the filing, so this agrees with SA payroll:
 *   - SP tables: the generated `inspected_at` (visit START for a dated row, submitted_at for a legacy row).
 *     A visit made Monday and filed Thursday is Monday's inspection.
 *   - DET tables have no inspected_at: they keep submitted_at.
 * Instants come from different sources, so they are compared as epoch ms, never as strings.
 *
 * SP tables (store-level):  sa_inspections_sp, sa_inspections_planet_sports_sp
 *   → filter by store_id (= entity.id directly)
 * DET tables (detachment-level): sa_inspections_det, sa_inspections_planet_sports_det
 *   → filter by detachment_id (mapped back to the store entity via detachmentId)
 *
 * Chunks .in() reads via selectInChunks (an SA covering many McDo stores can
 * easily exceed 50 ids).
 */
export async function getSaInspectionStaleness(
  supabase: unknown,
  entities: { id: string; name: string; detachmentId: string | null }[],
  opts?: { thresholdDays?: number },
): Promise<{ stale: StaleEntity[]; total: number }> {
  const threshold = opts?.thresholdDays ?? 7
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  if (entities.length === 0) return { stale: [], total: 0 }

  const storeIds = entities.map((e) => e.id)
  const detIds = entities.map((e) => e.detachmentId).filter(Boolean) as string[]

  // Initialize lastByEntity to null for every store entity
  const lastByEntity: Record<string, string | null> = {}
  for (const e of entities) lastByEntity[e.id] = null

  // Map from detachmentId → store entity id (so DET table rows resolve back to the store)
  const detToStore = new Map(
    entities.filter((e) => e.detachmentId).map((e) => [e.detachmentId as string, e.id]),
  )

  /** Update lastByEntity[key] if iso is later than what we have. */
  const noteLatest = (key: string | null, iso: string | null) => {
    if (!key || !iso) return
    if (!(key in lastByEntity)) return
    const cur = lastByEntity[key]
    if (!cur || Date.parse(iso) > Date.parse(cur)) lastByEntity[key] = iso
  }

  // SP tables → store_id is the entity id directly.
  if (storeIds.length > 0) {
    for (const t of ['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] as const) {
      const rows = await selectInChunks<{ store_id: string; inspected_at: string }>(
        storeIds,
        (chunk) => {
          const q = sb.from(t).select('store_id, inspected_at').in('store_id', chunk).is('deleted_at', null)
          return q
        },
      )
      for (const r of rows) noteLatest(r.store_id, r.inspected_at)
    }
  }

  // DET tables → detachment_id; map back to the store entity.
  if (detIds.length > 0) {
    for (const t of ['sa_inspections_det', 'sa_inspections_planet_sports_det'] as const) {
      // inspected_at (20261218100000): the visit start for a dated row, submitted_at for an undated one: the instant payroll credits.
      const rows = await selectInChunks<{ detachment_id: string; inspected_at: string }>(
        detIds,
        (chunk) => sb.from(t).select('detachment_id, inspected_at').in('detachment_id', chunk).is('deleted_at', null),
      )
      for (const r of rows) noteLatest(detToStore.get(r.detachment_id) ?? null, r.inspected_at)
    }
  }

  const nowMs = Date.now()
  const stale = deriveStaleEntities(
    entities.map((e) => ({ id: e.id, name: e.name })),
    lastByEntity,
    nowMs,
    threshold,
  )
  return { stale, total: stale.length }
}
