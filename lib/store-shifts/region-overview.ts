// lib/store-shifts/region-overview.ts
//
// The rows of the Dashboards' "By region" (McDonald's) and "By area" (Planet Sports) tables, from the figures the loaders
// already produce. Pure and client-safe. Scheduled figures and unfilled posts are today's stores; authorized posts,
// man-hours and relievers are the as-of cohort's (`auth`). The region list is the union of both (mergeManHourRows).
import type { AuthAsOfView } from './auth-view'
import type { ClientShiftConfig } from './clients'
import { mergeManHourRows, type ManHourRow } from './man-hour-rows'
import type { ManpowerAgg, StoreRollup } from './manpower-rollup'
import { buildRegionManHourSubRows, buildRegionSubRows } from './region-subrows'

const COMBINED = 'Combined'

/** Shift-length post counts per region (the Dashboard's `SummaryView`). */
export interface RegionOverviewSummary {
  regions: { region: string; cells: { hours: number; day: number; night: number }[] }[]
}

type Agg = Pick<ManpowerAgg, 'manHours'>

/** Unfilled posts (roster) of one region's stores; Combined = every store, so it equals `agg.vacancies`. */
const unfilledIn = (stores: readonly Pick<StoreRollup, 'region' | 'vacancies'>[], region: string) =>
  stores.reduce((n, s) => (region === COMBINED || s.region === region ? n + s.vacancies : n), 0)

// ---- McDonald's ---------------------------------------------------------------------------------------------------

export interface McdoShiftLengthRow {
  hours: number
  day: number
  night: number
  /** Null for the whole region when its shift-length rows would not add up to its scheduled total (odd lengths). */
  manHoursScheduled: number | null
}

/** One stored area of a region. Null = the figure is not in the data for this area (shown as "—", never 0). */
export interface McdoAreaRow {
  /** 'Unspecified' = stores with no area. */
  area: string
  /** A store of today's is in it: Territories can be filtered to it. */
  hasStore: boolean
  dayPosts: number | null
  nightPosts: number | null
  manHoursScheduled: number | null
  manHoursAuthorized: number | null
  manHoursDelta: number | null
  manHoursWeek: number | null
}

export interface McdoRegionDetails {
  shiftLengths: McdoShiftLengthRow[]
  /** Empty unless the region has more than one area. */
  areas: McdoAreaRow[]
  /** Authorized posts ON the as-of day (the row's own columns count any day that week). */
  postsOnAsOf: { day: number; night: number; total: number }
  relievers: { day: number; night: number }
}

export interface McdoRegionRow {
  /** The region as the rollup names it; 'Combined' for the all-regions row. */
  key: string
  label: string
  kind: 'region' | 'combined'
  dayScheduled: number
  dayAuthorized: number
  nightScheduled: number
  nightAuthorized: number
  manHoursScheduled: number
  manHoursAuthorized: number
  manHoursDelta: number
  manHoursWeek: number
  relievers: number
  unfilled: number
  details: McdoRegionDetails
}

type McdoStore = Pick<StoreRollup, 'region' | 'area' | 'dayWindow' | 'nightWindow' | 'dayHours' | 'nightHours' | 'vacancies'>
type McdoAuth = Pick<AuthAsOfView, 'authManHours' | 'relievers' | 'idofPosts' | 'idofPostsWeek' | 'stores'>

function shiftLengthRows(cells: RegionOverviewSummary['regions'][number]['cells'], regionManHours: number): McdoShiftLengthRow[] {
  const total = cells.reduce((n, c) => n + c.hours * (c.day + c.night), 0)
  const addsUp = Math.abs(total - regionManHours) < 1e-6
  return cells.map((c) => ({ ...c, manHoursScheduled: addsUp ? c.hours * (c.day + c.night) : null }))
}

function areaRows(stores: readonly McdoStore[], authStores: McdoAuth['stores'], region: string): McdoAreaRow[] {
  // The sub-row builders filter by region; the all-regions row takes every store.
  const scoped = <T extends { region: string }>(list: readonly T[]) =>
    region === COMBINED ? list.map((s) => ({ ...s, region })) : [...list]
  const posts = new Map(buildRegionSubRows(scoped(stores), region).map((r) => [r.area, r]))
  const hours = new Map(buildRegionManHourSubRows(scoped(stores), scoped(authStores), region).map((r) => [r.area, r]))
  const areas = [...new Set([...posts.keys(), ...hours.keys()])]
  if (areas.length < 2) return []
  const today = new Set(scoped(stores).filter((s) => s.region === region).map((s) => s.area ?? 'Unspecified'))
  return areas.map((area) => {
    const p = posts.get(area)
    const h = hours.get(area)
    return {
      area,
      hasStore: today.has(area),
      dayPosts: p?.dayPosts ?? null,
      nightPosts: p?.nightPosts ?? null,
      manHoursScheduled: h?.scheduled ?? null,
      manHoursAuthorized: h?.authorized ?? null,
      manHoursDelta: h ? h.scheduled - h.authorized : null,
      manHoursWeek: h ? h.scheduled * 7 : null,
    }
  })
}

export function buildMcdoRegionRows(input: {
  summary: RegionOverviewSummary
  /** Today's stores. */
  stores: readonly McdoStore[]
  agg: Agg
  auth: McdoAuth
  config: ClientShiftConfig
}): McdoRegionRow[] {
  const { summary, stores, agg, auth, config } = input
  return mergeManHourRows(config.regions, agg.manHours, auth.authManHours).map(({ region, scheduled, authorized }) => {
    const cells = summary.regions.find((r) => r.region === region)?.cells ?? []
    const onDay = auth.idofPosts.find((p) => p.region === region)
    const week = auth.idofPostsWeek.find((p) => p.region === region)
    const relievers = auth.relievers.find((r) => r.region === region)?.cell
    return {
      key: region,
      label: region === COMBINED ? 'All regions' : (config.regionLabel?.(region) ?? region),
      kind: region === COMBINED ? 'combined' : 'region',
      dayScheduled: cells.reduce((n, c) => n + c.day, 0),
      dayAuthorized: week?.day ?? 0,
      nightScheduled: cells.reduce((n, c) => n + c.night, 0),
      nightAuthorized: week?.night ?? 0,
      manHoursScheduled: scheduled.total,
      manHoursAuthorized: authorized.total,
      manHoursDelta: scheduled.total - authorized.total,
      manHoursWeek: scheduled.total * 7,
      relievers: relievers?.total ?? 0,
      unfilled: unfilledIn(stores, region),
      details: {
        shiftLengths: shiftLengthRows(cells, scheduled.total),
        areas: areaRows(stores, auth.stores, region),
        postsOnAsOf: { day: onDay?.day ?? 0, night: onDay?.night ?? 0, total: (onDay?.day ?? 0) + (onDay?.night ?? 0) },
        relievers: { day: relievers?.ds ?? 0, night: relievers?.ns ?? 0 },
      },
    }
  })
}

// ---- Planet Sports ------------------------------------------------------------------------------------------------

/** A store with a saved duty window: its schedule against the authorized headcount. */
export interface PsWindowedStore {
  id: string
  name: string
  window: string | null
  windowHours: number | null
  /** Permanent IDOF headcount on the as-of date. */
  authorized: number
  /** Window and IDOF hours differ. Only said when the view is today: it compares today's two records. */
  drift: boolean
}

export interface PsAreaRow {
  /** The area as the rollup names it; 'Combined' for the all-areas row. */
  area: string
  label: string
  kind: 'area' | 'combined'
  manHoursScheduled: number
  manHoursAuthorized: number
  manHoursDelta: number
  relievers: number
  unfilled: number
  /** Empty on the all-areas row, so each store is listed once. */
  windowedStores: PsWindowedStore[]
}

type PsStore = Pick<StoreRollup, 'id' | 'name' | 'region' | 'basis' | 'dayWindow' | 'dayHours' | 'dayDrift' | 'vacancies'>
type PsAuth = Pick<AuthAsOfView, 'authManHours' | 'relievers' | 'stores' | 'isToday'>

export function buildPsAreaRows(input: {
  /** Today's stores. */
  stores: readonly PsStore[]
  agg: Agg
  auth: PsAuth
  config: ClientShiftConfig
}): PsAreaRow[] {
  const { stores, agg, auth, config } = input
  const windowed = stores.filter((s) => s.basis === 'window')
  const authDay = new Map(auth.stores.map((s) => [s.id, s.authDayToday]))
  const merged = mergeManHourRows(config.regions, agg.manHours, auth.authManHours)
  const known = new Set(merged.map((r) => r.region))
  const zero = { day: 0, night: 0, total: 0 }
  // A windowed store's area always has a row, even one neither man-hour list names; all-areas stays last.
  const extra: ManHourRow[] = [...new Set(windowed.map((s) => s.region))]
    .filter((region) => !known.has(region))
    .map((region) => ({ region, scheduled: zero, authorized: zero }))
  const rows = [...merged.filter((r) => r.region !== COMBINED), ...extra, ...merged.filter((r) => r.region === COMBINED)]

  return rows.map(({ region, scheduled, authorized }) => ({
    area: region,
    label: region === COMBINED ? 'All areas' : region,
    kind: region === COMBINED ? 'combined' : 'area',
    manHoursScheduled: scheduled.total,
    manHoursAuthorized: authorized.total,
    // Planet Sports rounds both sides first, so the difference matches the two figures shown.
    manHoursDelta: Math.round(scheduled.total) - Math.round(authorized.total),
    relievers: auth.relievers.find((r) => r.region === region)?.cell.total ?? 0,
    unfilled: unfilledIn(stores, region),
    windowedStores: windowed
      .filter((s) => s.region === region)
      .map((s) => ({
        id: s.id,
        name: s.name,
        window: s.dayWindow,
        windowHours: s.dayHours,
        authorized: authDay.get(s.id) ?? 0,
        drift: auth.isToday && s.dayDrift,
      })),
  }))
}
