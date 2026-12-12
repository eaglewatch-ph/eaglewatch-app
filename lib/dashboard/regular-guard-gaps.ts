// lib/dashboard/regular-guard-gaps.ts
// Pure rows of the admin "IDOF gaps now" and "Lacking regular guards" cards. One row per POOL (a main + its
// live subs, or one unlinked detachment), keyed by the main: gap = required − onDuty, positive gaps only,
// biggest first. Lives outside the 'use server' action files, which may export only async functions.
export type PooledRequirement = { name: string; clientName: string | null; required: number; onDuty: number; subCount: number }
export type RegularGuardGapRow = { id: string; name: string; clientName: string | null; required: number; gap: number }

export function regularGuardGapRows(pools: ReadonlyMap<string, PooledRequirement>): RegularGuardGapRow[] {
  const out: RegularGuardGapRow[] = []
  for (const [id, p] of pools) {
    const gap = p.required - p.onDuty
    if (!(gap > 0)) continue
    out.push({
      id,
      name: p.subCount > 0 ? `${p.name} (+${p.subCount} sub)` : p.name,
      clientName: p.clientName,
      required: p.required,
      gap,
    })
  }
  return out.sort((a, b) => b.gap - a.gap || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}
