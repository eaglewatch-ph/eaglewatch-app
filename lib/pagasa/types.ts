// lib/pagasa/types.ts
// Normalized PAGASA tropical-cyclone status. Stable internal shape so the public
// route, the site overlay, and the storm anomaly never depend on the (fragile,
// no-official-API) upstream source — the parser is the only thing that changes
// if PAGASA's bulletin format moves.
export type PagasaSignal = {
  province: string // PAGASA wind-signal area name (province / locality)
  level: 1 | 2 | 3 | 4 | 5
}

export type PagasaStatus = {
  active: boolean
  cyclone?: { name: string; category: string; updatedAt: string | null }
  signals: PagasaSignal[]
  fetchedAt: string // ISO
}

/** The graceful "no active disturbance" payload — returned on any fetch/parse
 *  failure so consumers always render a clean quiet state instead of breaking. */
export function quietStatus(fetchedAt: string): PagasaStatus {
  return { active: false, signals: [], fetchedAt }
}
