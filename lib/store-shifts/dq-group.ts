// lib/store-shifts/dq-group.ts
// Presentation-side DQ grouping (spec §4.5): for fallback-basis clients the
// missing-window flags are expected to be numerous (PS: 55 of 61 sites), so
// they collapse into one grouped summary line with the per-site list behind
// an expand. Windows-only clients (McDo) keep every item flat — unchanged.
import type { ClientShiftConfig } from './clients'
import type { DqItem } from './manpower-rollup'

export interface DqGroup {
  kind: DqItem['kind']
  label: string
  items: DqItem[]
}

export interface GroupedDq {
  groups: DqGroup[]
  flat: DqItem[]
}

export function groupDqForClient(dq: DqItem[], config: ClientShiftConfig): GroupedDq {
  if (config.basis !== 'windows-first-idof-fallback') return { groups: [], flat: dq }
  const grouped = dq.filter((d) => d.kind === 'idof_no_window')
  const flat = dq.filter((d) => d.kind !== 'idof_no_window')
  if (grouped.length === 0) return { groups: [], flat }
  // A store with IDOF posts on BOTH shifts but no window pushes two
  // idof_no_window items (day + night) — collapse to one row per detId so the
  // list length matches the distinct-site count the label reports.
  const seen = new Set<string>()
  const items = grouped.filter((g) => (seen.has(g.detId) ? false : (seen.add(g.detId), true)))
  const sites = items.length
  return {
    groups: [{
      kind: 'idof_no_window',
      label: `${sites} site${sites === 1 ? '' : 's'} missing duty windows`,
      items,
    }],
    flat,
  }
}
