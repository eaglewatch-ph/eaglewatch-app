// lib/dashboard/lacking-reliever-rows.ts
// Pure math of the admin "Lacking relievers" card (a 'use server' file may export only async functions, so the
// rows are built here and imported by lib/dashboard/actions/lacking-relievers.ts).
//
// One row per POOL (spec §4): a stamped snapshot row of a main carries the pool's weekly basis; a stamped sub row
// carries no figures of its own and is skipped. Reliever demand is floored ONCE at the displayed unit
// (relieversNeeded = max(0, floor(Σ weekly demand))), never Math.ceil, and lacking = max(0, relieversNeeded − cushion).
// A LEGACY row (written before the first pooled snapshot, pool_detachment_id NULL) keeps the legacy per-detachment
// reading, floored: floor(required_relievers_count) − actual_reliever.
// The 4:1 / 6:1 override modes re-run the §4 formula at the fixed ratio on the same weekly basis.
import { readSnapshotAtom, type SnapshotLegacyColumns, type SnapshotPoolColumns } from '@/lib/demand/snapshot-read'
import { computePoolFigures, floorDemand } from '@/lib/demand/relievers'

export type LackingSnapRow = { detachment_id: string } & SnapshotPoolColumns & SnapshotLegacyColumns & {
  required_relievers_count: number | null
  actual_reliever: number | null
}
export type LackingDetInfo = { name: string; reliever_ratio: string | null; clientName: string | null }
export type LackingRatioMode = 'default' | 4 | 6
export type LackingRelieverRow = { id: string; name: string; clientName: string | null; required: number; lacking: number }

/** Finite number (or finite numeric string), else 0 — a null / missing snapshot column never turns a figure into NaN. */
function num(x: number | string | null | undefined): number {
  // numeric columns can arrive as strings from PostgREST (see snapshot-read.ts)
  if (typeof x === 'number') return Number.isFinite(x) ? x : 0
  if (typeof x === 'string' && x.trim() !== '' && Number.isFinite(Number(x))) return Number(x)
  return 0
}

export function lackingRelieverRows(
  snaps: readonly LackingSnapRow[],
  dets: ReadonlyMap<string, LackingDetInfo>,
  ratioMode: LackingRatioMode,
): LackingRelieverRow[] {
  const out: LackingRelieverRow[] = []
  for (const s of snaps) {
    const det = dets.get(s.detachment_id)
    if (!det) continue
    const read = readSnapshotAtom(s, det.reliever_ratio)
    if (read.kind === 'pooled') continue // a sub: its main's row carries the pool

    let required: number
    let lacking: number
    if (read.stamped) {
      const atom = ratioMode === 'default' ? read.atom : { ...read.atom, k: ratioMode, relieverRatio: `${ratioMode}:1` }
      const f = computePoolFigures(atom)
      required = f.relieversNeeded
      lacking = f.lackingRelievers
    } else {
      // Legacy row. `required_relievers_count` is NULL when the old function could not derive it.
      if (ratioMode === 'default') {
        if (s.required_relievers_count == null) continue
        required = Math.max(0, floorDemand(num(s.required_relievers_count)))
      } else {
        required = Math.max(0, floorDemand((num(s.regular_ds_count) + num(s.regular_ns_count)) / ratioMode))
      }
      lacking = Math.max(0, required - num(s.actual_reliever))
    }
    if (!(lacking > 0)) continue
    // The "(+N sub)" label comes from the STAMPED membership (pool_member_count - 1), the same pool the figures
    // were computed over; a legacy row is not pooled, and live links may have changed since the snapshot.
    const subs = read.stamped ? Math.max(0, num(s.pool_member_count) - 1) : 0
    const name = subs > 0 ? `${det.name} (+${subs} sub)` : det.name
    out.push({ id: s.detachment_id, name, clientName: det.clientName, required, lacking })
  }
  return out.sort((a, b) => b.lacking - a.lacking)
}
