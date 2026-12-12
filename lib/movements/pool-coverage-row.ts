// Per-row coverage fields for the admin guard-movement pages (Queue, Tracker, Borrowed).
// These are ADMIN-only surfaces, so a sub-detachment row shows its POOL's figures, labelled
// with the main's name (spec §6.2 / §8) — never an unlabelled per-sub verdict. Plain data only:
// the result crosses into client components (RSC boundary).
import { coverageFiguresOf, type CoverageEntry } from '@/lib/detachments/coverage'
import type { PoolFigures } from '@/lib/demand/relievers'

export type MovementCoverageFields = {
  coverage: { authorized: number; onDuty: number } | null
  relievers: PoolFigures | null
  pooledWith: string | null
}

export function movementCoverageFields(entry: CoverageEntry | undefined | null): MovementCoverageFields {
  if (!entry) return { coverage: null, relievers: null, pooledWith: null }
  const f = coverageFiguresOf(entry)
  return {
    coverage: { authorized: f.authorized, onDuty: f.onDuty },
    relievers: f.relievers ?? null,
    pooledWith: entry.kind === 'pooled' ? entry.mainName : null,
  }
}
