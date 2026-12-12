import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getCoverageForDetachments, type CoverageEntry } from '@/lib/detachments/coverage'
import { isLiveDetachment, resolvePools, type Pool } from '@/lib/detachments/pools'

// On-duty per sub-detachment for the Sub-detachments tab. Staffing is read per POOL (hard rule h16): one
// getCoverageForDetachments call for every sub on the page (it chunks its own reads), and the sub's OWN counts are
// display-only - a sub never carries a verdict, so the UI shows numbers, never a colour or a short/covered state.

export type SubOnDuty = { onDuty: number; incoming: number }

export function ownStaffOf(e: CoverageEntry): SubOnDuty {
  return e.kind === 'pooled'
    ? { onDuty: e.own.onDuty, incoming: e.own.incoming }
    : { onDuty: e.onDuty, incoming: e.incoming }
}

export async function loadSubOnDuty(
  supabase: SupabaseClient, ids: string[], today: string,
): Promise<{ byId: Record<string, SubOnDuty>; failed: boolean }> {
  const unique = Array.from(new Set(ids.filter(Boolean)))
  if (unique.length === 0) return { byId: {}, failed: false }
  try {
    const entries = await getCoverageForDetachments(supabase, unique, today)
    const byId: Record<string, SubOnDuty> = {}
    for (const [id, e] of entries) byId[id] = ownStaffOf(e)
    return { byId, failed: false }
  } catch (error) {
    console.error('[sub on-duty] load failed', { count: unique.length, error })
    return { byId: {}, failed: true }
  }
}

/** The supervisors-portal roster for exactly these detachments (the admin `?dets=` scope the Demand page and the
 *  detachments list already use). Pass a pool's canonical live `memberIds`. */
export function pooledRosterHref(ids: string[]): string | null {
  if (ids.length === 0) return null
  const base = '/dashboard/supervisors-portal/roster'
  return ids.length === 1 ? `${base}?det=${ids[0]}` : `${base}?dets=${ids.join(',')}`
}

export type PanelMode = 'pool' | 'sub'

/** The link for a RESOLVED pool. No pool (this detachment is terminated or expired) = no link. In pool mode a pool of
 *  one (a main with no live subs) pools nothing, so there is no "pooled roster" to open; sub mode keeps the single
 *  `?det=` href (a live child of an expired parent is its own pool). */
export function rosterHrefForPool(pool: Pool | undefined, mode: PanelMode): string | null {
  if (!pool) return null
  if (mode === 'pool' && pool.memberIds.length <= 1) return null
  return pooledRosterHref(pool.memberIds)
}

/** False when the pool read cannot change the answer, so the page skips it: this detachment is itself terminated or
 *  expired (no pool, no link), or, in pool mode, the subs read SUCCEEDED and every sub is terminated (a pool of one).
 *  A failed subs read, or any sub that may still be live, needs the resolved pool. */
export function shouldResolveRoster(a: {
  mode: PanelMode
  self: { status?: string | null; end_date?: string | null }
  subs: ReadonlyArray<{ status: string }>
  subsFailed: boolean
  today: string
}): boolean {
  if (!isLiveDetachment({ status: a.self.status ?? '', end_date: a.self.end_date ?? null }, a.today)) return false
  if (a.mode === 'pool' && !a.subsFailed && a.subs.every((s) => s.status === 'terminated')) return false
  return true
}

/** Merge the on-duty read into the rows: a failed read marks EVERY row null (shown as a dash, never a 0); a row the
 *  hub did not return stays undefined (hidden). */
export function applyOnDuty<T extends { id: string }>(
  rows: readonly T[], res: { byId: Record<string, SubOnDuty>; failed: boolean },
): Array<T & { onDuty?: number | null; incoming?: number | null }> {
  return rows.map((r) => {
    if (res.failed) return { ...r, onDuty: null, incoming: null }
    const c = res.byId[r.id]
    return c ? { ...r, onDuty: c.onDuty, incoming: c.incoming } : r
  })
}

/** "Open pooled roster" href for the detachment on this page, built from the canonical live pool (`resolvePools`:
 *  terminated / expired members are already out) - never a hand-built id list. A failed read means no link. */
export async function loadPooledRosterHref(
  supabase: SupabaseClient, id: string, today: string, mode: PanelMode,
): Promise<string | null> {
  try {
    const { pools, poolOf } = await resolvePools(supabase, [id], today)
    const poolId = poolOf.get(id)
    return rosterHrefForPool(poolId ? pools.get(poolId) : undefined, mode)
  } catch (error) {
    console.error('[sub on-duty] pool resolve failed', { detachmentId: id, error })
    return null
  }
}
