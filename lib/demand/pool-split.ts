// Per-site split of a pooled Demand-chart row's authorized regular DS / NS (issue #2606): "Cyber Park 8/8 + Cyber Park
// ADHOC 8/8" behind a pooled 16/16. Display only; it never changes a figure. Every member's snapshot row stores its OWN
// regular_ds_count / regular_ns_count (compute_demand_snapshot, req_reg CTE), so no migration is needed.
export type PoolSplitPart = { id: string; name: string; ds: number; ns: number }

// The split is shown only when it adds up to the DS and NS total on the row; a pool whose members do not sum to it (a
// saved-count stand-in, a decrease clamped at 0) would show a wrong breakdown, so it shows none.
export function buildPoolSplit(parts: PoolSplitPart[], totalDs: number, totalNs: number): PoolSplitPart[] | null {
  if (parts.length < 2) return null
  const ds = parts.reduce((a, x) => a + x.ds, 0)
  const ns = parts.reduce((a, x) => a + x.ns, 0)
  return ds === totalDs && ns === totalNs ? parts : null
}

export function formatPoolSplit(parts: PoolSplitPart[]): string {
  return parts.map((x) => `${x.name} ${x.ds}/${x.ns}`).join(' + ')
}
