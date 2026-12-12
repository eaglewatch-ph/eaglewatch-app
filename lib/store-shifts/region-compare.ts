// Rows for the region-compare grouped bar under the Stores-tab shift-count
// matrix. Pure; consumes the client-serialized SummaryView shape (cells array,
// not the Map-based ShiftSummary) so the client component calls it directly.
// Region-agnostic: callers pass the config's region list (never 'Combined').

export interface RegionCompareInput {
  hoursPresent: number[]
  regions: Array<{
    region: string
    cells: Array<{ hours: number; day: number; night: number }>
  }>
}

export interface RegionCompareRow {
  label: string
  /** post count per region name, aligned to the `regions` argument */
  values: Record<string, number>
}

export function buildRegionCompareRows(summary: RegionCompareInput, regions: string[]): RegionCompareRow[] {
  const cell = (region: string, hours: number, shift: 'day' | 'night'): number => {
    const reg = summary.regions.find((r) => r.region === region)
    const c = reg?.cells.find((c) => c.hours === hours)
    return c ? c[shift] : 0
  }
  return summary.hoursPresent.flatMap((h) =>
    (['day', 'night'] as const).map((shift) => ({
      label: `${h}h ${shift === 'day' ? 'Day' : 'Night'}`,
      values: Object.fromEntries(regions.map((r) => [r, cell(r, h, shift)])),
    })),
  )
}
