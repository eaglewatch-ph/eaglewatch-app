// Pure view-model for the page-wide result summary line. No React/DOM so it
// is unit-testable and shared by the desktop + mobile summary renders.

export type ActiveFilter = {
  /** stable key (e.g. 'status', 'det', 'q', 'reapplied') */
  key: string
  /** human label shown in the chip (e.g. 'Active', 'McDo Katipunan') */
  label: string
  /** href that removes THIS filter while preserving the others */
  clearHref: string
  /**
   * Optional client-side clear handler for THIS filter. When supplied, the
   * chip renders as a <button> calling this instead of navigating
   * `clearHref` — lets a consumer that filters client-side (shallow
   * History-API URL, no RSC round-trip) reset its own state directly.
   * `clearHref` remains the fallback when this is omitted.
   */
  onClear?: () => void
}

export type ResultSummary = {
  /** filtered total across all sections */
  total: number
  /** removable chips for each active filter (empty labels dropped) */
  chips: ActiveFilter[]
  hasActiveFilters: boolean
}

export function buildResultSummary(input: {
  sectionTotals: number[]
  activeFilters: ActiveFilter[]
}): ResultSummary {
  const total = input.sectionTotals.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
  const chips = input.activeFilters.filter((f) => f.label.trim().length > 0)
  return { total, chips, hasActiveFilters: chips.length > 0 }
}
