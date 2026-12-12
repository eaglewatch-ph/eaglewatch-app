// lib/store-shifts/idof-matrix.ts
// Region × shift view of IDOF-authorized posts — the "IDOF" side of the
// view-only "Windows | IDOF" basis toggle on the McDo Shift-count matrix.
// Pure and client-safe (imports only buildRegionOrder from ./clients, no
// server-only deps) so a 'use client' component may import it directly.
import { buildRegionOrder } from './clients'

export interface IdofPost {
  region: string
  day: number
  night: number
}

export interface IdofMatrixRow {
  region: string
  day: number
  night: number
  total: number
}

/**
 * Region × shift view of IDOF-authorized posts (McDo "IDOF" basis toggle).
 * Order follows buildRegionOrder(configRegions, …) so it matches the Windows
 * matrix; config regions absent from the data still emit a zero row.
 *
 * `agg.idofPosts` already contains its own 'Combined' row, and
 * buildRegionOrder unconditionally appends 'Combined' too — passing idofPosts
 * straight through would duplicate it. Filter it out of the `items` argument
 * so buildRegionOrder's own append is the only source of 'Combined', keeping
 * it last and exactly once.
 */
export function buildIdofMatrixRows(idofPosts: IdofPost[], configRegions: string[]): IdofMatrixRow[] {
  const byRegion = new Map(idofPosts.map((p) => [p.region, p]))
  const nonCombined = idofPosts.filter((p) => p.region !== 'Combined')
  const order = buildRegionOrder(configRegions, nonCombined.map((p) => ({ region: p.region })))
  return order.map((region) => {
    const p = byRegion.get(region)
    const day = p?.day ?? 0
    const night = p?.night ?? 0
    return { region, day, night, total: day + night }
  })
}
