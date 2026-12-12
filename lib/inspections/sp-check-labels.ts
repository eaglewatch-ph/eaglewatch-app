// Display labels for the shared single-post ("SP") inspection checks.
//
// McDonald's and Planet Sports each store SP inspections in their own table
// (`sa_inspections_sp` vs `sa_inspections_planet_sports_sp`) but the two tables
// share the same column NAMES. The food-service (McDonald's) wording does not fit
// the retail (Planet Sports) context, so several checks are re-labelled for
// Planet Sports only. Keyed by DB column name so every surface — the new-report
// form, the detail/edit view, the list-dashboard heatmap, and the public share
// page — resolves identical text for a given brand (no drift across the four).
//
// Pure + client-safe (no server-only deps) so `'use client'` components can import it.

export type SpInspectionBrand = 'mcdonalds' | 'planet_sports'

/** Planet Sports (retail) overrides for the SP checks, keyed by DB column name.
 *  Any column not listed here keeps its McDonald's/base label. */
export const PS_SP_LABEL_OVERRIDES: Record<string, string> = {
  lfo_compliant: 'Bulk order compliant report',
  midnight_sales_violation: 'Contractor violation observed',
  break_receipts_compliant: 'Break / relief time compliant',
  parking_overstaying: 'Loitering / overstaying violation observed',
  generator_set_ok: 'Cash register UPS battery back-up',
  alarm_backdoor_ok: 'Vault / Safe alarm',
  parking_monitored: 'Electronic Article Surveillance (EAS) in store facade',
  parking_slots_count: 'No. of store entrances / exits',
  drive_thru_present: 'Store has independent mall shoppers access',
  drive_thru_checked: 'Independent mall shoppers access checked / monitored',
  rm_mic_on_duty: 'Store Manager / Assistant Store Manager on duty',
  rm_mic_name: 'Store Manager / ASM Name',
  rm_mic_contact: 'Store Manager / ASM Contact #',
  rm_mic_concerns: 'Store Manager / ASM Concerns',
}

/** Resolve the display label for SP check `field` under client `brand`.
 *  Falls back to the McDonald's/base label when the brand has no override. */
export function spCheckLabel(field: string, brand: SpInspectionBrand, base: string): string {
  return brand === 'planet_sports' ? (PS_SP_LABEL_OVERRIDES[field] ?? base) : base
}
