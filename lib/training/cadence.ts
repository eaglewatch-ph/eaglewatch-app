// lib/training/cadence.ts
// Pure, EDGE-SAFE cadence-override resolution for LMS re-certification (Phase 8).
// Decides the EFFECTIVE refresher cadence for a (guard, curriculum, module) by layering
// client/detachment overrides on top of the module default. NO server-only / next imports.

export type CadenceUnit = 'months' | 'days'

export interface ModuleDefaultCadence {
  value: number | null
  unit: CadenceUnit | null
}

export type CadenceSource = 'module' | 'client' | 'detachment'

/** One override row already filtered to THIS (curriculum, module-or-track, guard target). */
export interface OverrideCandidate {
  scope: 'module' | 'track' // module_id set vs NULL
  target: 'detachment' | 'client'
  mode: 'interval' | 'never'
  value: number | null
  unit: CadenceUnit | null
}

export interface ResolvedCadence {
  value: number | null // null = no recurrence (non-recurring or 'never')
  unit: CadenceUnit | null
  source: CadenceSource
}

/** Precedence rank: most-specific TARGET dominates, then module-specific beats track-level.
 *  0 det+module · 1 det+track · 2 client+module · 3 client+track. Lower wins. */
export function candidateRank(c: OverrideCandidate): number {
  const targetBit = c.target === 'detachment' ? 0 : 2
  const scopeBit = c.scope === 'module' ? 0 : 1
  return targetBit + scopeBit
}

/** Resolve the effective cadence. The lowest-rank candidate wins:
 *  - 'never'    → suppress recurrence (value/unit null), source = its target
 *  - 'interval' → its value/unit, source = its target
 *  No candidate → module default, source 'module'. */
export function resolveCadence(
  moduleDefault: ModuleDefaultCadence,
  candidates: OverrideCandidate[],
): ResolvedCadence {
  if (candidates.length > 0) {
    const winner = [...candidates].sort((a, b) => candidateRank(a) - candidateRank(b))[0]
    if (winner.mode === 'never') return { value: null, unit: null, source: winner.target }
    return { value: winner.value, unit: winner.unit, source: winner.target }
  }
  return { value: moduleDefault.value ?? null, unit: moduleDefault.unit ?? null, source: 'module' }
}
