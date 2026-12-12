// lib/store-shifts/auth-view.ts
//
// The IDOF-authorized slice of a manpower rollup, for the Dashboard's "IDOF
// authorization as of" date. The IDOF ledger is dated, so authorized figures can
// be recomputed for any day; duty windows and the roster only exist for "now",
// so everything else on the Dashboard stays today. Pure + client-safe (types and
// plain data only) — the server computes it, the client tables read it.
import type { IdofEntry } from '@/types/master-lists'
import { authorizedGdsForDateWithTemp } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { authDateLabel } from './date-range'
import type { ManpowerAgg, ManpowerRollup } from './manpower-rollup'

export interface AuthStoreRow {
  id: string
  name: string
  region: string
  area: string | null
  brand: string | null
  /** end_date when the store is now terminated (closed since the as-of date), else null */
  closedOn: string | null
  authDayToday: number
  authNightToday: number
  authManHoursDay: number
  authManHoursNight: number
}

/** What the temporary IDOF lines would add / remove on the as-of date — shown as a note, never folded in. */
export interface AuthTemporaryNote { augment: number; reduce: number; stores: number }

export interface AuthAsOfView {
  asOf: string
  isToday: boolean
  authManHours: ManpowerAgg['authManHours']
  relievers: ManpowerAgg['relievers']
  relieverByRatio: ManpowerAgg['relieverByRatio']
  relieverTotal: ManpowerAgg['relieverTotal']
  /** SAME-DAY permanent post counts by region (IDOF matrix, PDF counts) */
  idofPosts: ManpowerAgg['idofPosts']
  /** WEEKLY post presence (shiftHasPost over the date's week) by region — the reconciliation only */
  idofPostsWeek: ManpowerAgg['idofPosts']
  /** the cohort's per-store authorized rows (closed-since stores included) */
  stores: AuthStoreRow[]
  closedSince: number
  undatedClosed: number
  /** stores left out because the date falls inside a recorded closed period (they reopened later) */
  closedPeriod: number
  temporary: AuthTemporaryNote
}

export function buildAuthView(input: {
  rollup: Pick<ManpowerRollup, 'agg' | 'perStore'>
  idofsByDet: Map<string, IdofEntry[]>
  asOf: string
  isToday: boolean
  closedOnById?: Map<string, string>
  undatedClosed?: number
  closedPeriod?: number
}): AuthAsOfView {
  const { rollup: { agg, perStore }, idofsByDet, asOf, isToday } = input
  const closedOnById = input.closedOnById ?? new Map<string, string>()
  const stores: AuthStoreRow[] = []
  // Same-day posts: the permanent headcount on the date itself (authDayToday is computed for `asOf`).
  const sameDay = new Map<string, { day: number; night: number }>(agg.idofPosts.map((p) => [p.region, { day: 0, night: 0 }]))
  const bump = (region: string, k: 'day' | 'night') => {
    for (const r of [region, 'Combined']) {
      const c = sameDay.get(r) ?? { day: 0, night: 0 }
      c[k] += 1
      sameDay.set(r, c)
    }
  }
  const temporary: AuthTemporaryNote = { augment: 0, reduce: 0, stores: 0 }
  for (const s of perStore) {
    stores.push({
      id: s.id, name: s.name, region: s.region, area: s.area, brand: s.brand,
      closedOn: closedOnById.get(s.id) ?? null,
      authDayToday: s.authDayToday, authNightToday: s.authNightToday,
      authManHoursDay: s.authManHoursDay, authManHoursNight: s.authManHoursNight,
    })
    if (s.authDayToday > 0) bump(s.region, 'day')
    if (s.authNightToday > 0) bump(s.region, 'night')
    const idofs = idofsByDet.get(s.id) ?? []
    let touched = false
    for (const shift of ['day', 'night'] as const) {
      const t = authorizedGdsForDateWithTemp(idofs, asOf, shift).temporary
      if (t > 0) { temporary.augment += t; touched = true }
      if (t < 0) { temporary.reduce += -t; touched = true }
    }
    if (touched) temporary.stores += 1
  }
  return {
    asOf,
    isToday,
    authManHours: agg.authManHours,
    relievers: agg.relievers,
    relieverByRatio: agg.relieverByRatio,
    relieverTotal: agg.relieverTotal,
    idofPosts: agg.idofPosts.map((p) => ({ region: p.region, ...(sameDay.get(p.region) ?? { day: 0, night: 0 }) })),
    idofPostsWeek: agg.idofPosts,
    stores,
    closedSince: stores.filter((s) => s.closedOn != null).length,
    undatedClosed: input.undatedClosed ?? 0,
    closedPeriod: input.closedPeriod ?? 0,
    temporary,
  }
}

export { authDateLabel } from './date-range'

/** Display text for the as-of date next to a table title, e.g. "as of Sep 1, 2026" / "as of today (Oct 6, 2026)". */
export function describeAuthAsOf(auth: Pick<AuthAsOfView, 'asOf' | 'isToday'>): string {
  const long = authDateLabel(auth.asOf)
  return auth.isToday ? `as of today (${long})` : `as of ${long}`
}
