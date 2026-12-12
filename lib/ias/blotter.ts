// lib/ias/blotter.ts
//
// Format / parse the IAS blotter case number. The actual seq comes from the
// DB sequence `ias_blotter_seq` (created in the Phase 0 migration); this
// module only handles the IAS-YYYY-NNNN string format.

export function formatBlotterCase(year: number, seq: number): string {
  const padded = String(seq).padStart(4, '0')
  return `IAS-${year}-${padded}`
}

export function parseBlotterCase(
  value: string,
): { year: number; seq: number } | null {
  const m = /^IAS-(\d{4})-(\d+)$/.exec(value)
  if (!m) return null
  return { year: Number(m[1]), seq: Number(m[2]) }
}
