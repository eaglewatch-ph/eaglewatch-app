import { hoursBetween } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { buildRegionOrder, type ClientShiftConfig } from './clients'
import type { IdofEntry } from '@/types/master-lists'
import { deriveIdofShiftRows } from './idof-basis'
import { countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

/**
 * Client store shift-hour count — the shared, client-parameterized core
 * behind the McDonald's and Planet Sports Stores tabs (spec 2026-07-02).
 *
 * A "shift" (post) is counted from its explicit duty window
 * (`duty_ds_start`+`duty_ds_end` for day, `duty_ns_*` for night). We
 * deliberately DO NOT key off `ds_count`/`ns_count` — those static columns
 * lie (invariant #3) and produce phantom shifts. Under the
 * 'windows-first-idof-fallback' basis (Task 7) a detachment with no windows
 * at all derives posts from its IDOF ledger instead.
 *
 * Each post is a single post, so guards === posts per bucket.
 */

export type ShiftKey = 'day' | 'night'

export interface ShiftCountInput {
  id: string
  name: string
  city: string | null
  area: string | null
  status: string
  /** Saved guard counts (the per-store rule's fallback for a store no permanent IDOF covers) and the store's start date
   *  (the saved count applies from it; NULL = every date). REQUIRED so a loader that forgets to select them fails typecheck. */
  ds_count: number | null
  ns_count: number | null
  start_date: string | null
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
}

export interface StoreShiftRow {
  detachmentId: string
  store: string
  city: string | null
  region: string
  shift: ShiftKey
  hours: number
  /** "HH:MM-HH:MM" for window rows; null on IDOF-derived rows (IDOFs carry no clock times) */
  window: string | null
  basis: 'window' | 'idof'
}

export interface ShiftCell {
  day: number
  night: number
}

export interface RegionSummary {
  region: string
  /** hours (e.g. 12, 10) -> {day, night} post counts */
  byHours: Map<number, ShiftCell>
  totalPosts: number
}

export interface ShiftSummary {
  regions: RegionSummary[]
  /** distinct hour values found, sorted descending (e.g. [12, 10]) */
  hoursPresent: number[]
  totalPosts: number
  distinctStores: number
}

const TERMINATED = 'terminated'

function fmtWindow(start: string, end: string): string {
  return `${start.slice(0, 5)}-${end.slice(0, 5)}`
}

/** Flatten detachment rows into one row per existing (windowed) post. */
export function buildShiftRows(
  input: ShiftCountInput[],
  config: ClientShiftConfig,
  idofsByDet?: Map<string, IdofEntry[]>,
  refDate?: string,
): StoreShiftRow[] {
  const rows: StoreShiftRow[] = []
  for (const d of input) {
    if (d.status === TERMINATED) continue
    const region = config.regionForArea(d.area)
    if (d.duty_ds_start && d.duty_ds_end) {
      rows.push({
        detachmentId: d.id,
        store: d.name,
        city: d.city,
        region,
        shift: 'day',
        hours: hoursBetween(d.duty_ds_start, d.duty_ds_end),
        window: fmtWindow(d.duty_ds_start, d.duty_ds_end),
        basis: 'window',
      })
    }
    if (d.duty_ns_start && d.duty_ns_end) {
      rows.push({
        detachmentId: d.id,
        store: d.name,
        city: d.city,
        region,
        shift: 'night',
        hours: hoursBetween(d.duty_ns_start, d.duty_ns_end),
        window: fmtWindow(d.duty_ns_start, d.duty_ns_end),
        basis: 'window',
      })
    }
    // Fallback basis (spec §4.3): a det with NO windows at all derives posts
    // from its IDOF ledger. Per-detachment, not per-shift — a det with any
    // window behaves exactly as windows-only.
    const hasAnyWindow = !!((d.duty_ds_start && d.duty_ds_end) || (d.duty_ns_start && d.duty_ns_end))
    if (!hasAnyWindow && config.basis === 'windows-first-idof-fallback') {
      // Under fallback basis a windowless det MUST derive from its IDOF ledger;
      // refuse to silently undercount if the caller didn't supply it (§4.3).
      if (!idofsByDet || !refDate) {
        throw new Error('buildShiftRows: idofsByDet + refDate are required under the windows-first-idof-fallback basis')
      }
      const real = idofsByDet.get(d.id) ?? []
      // Count ledger for post presence (the idofsByDet read has no date filter: idofCoversStore(rows) is the whole-store answer).
      const count = countLedgerForStore(real, { id: d.id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, idofCoversStore(real))
      rows.push(...deriveIdofShiftRows({ id: d.id, name: d.name, city: d.city }, region, real, refDate, count))
    }
  }
  return rows
}

/** Round a shift length to a whole-hour bucket (windows are on the hour/half). */
function bucketHours(h: number): number {
  return Math.round(h)
}

function emptyCell(): ShiftCell {
  return { day: 0, night: 0 }
}

/** Aggregate flat shift rows into per-region + combined summaries. The region
 *  list flows from config (always with 'Combined' appended); a row region not
 *  in the config (e.g. PS 'Other' fallback) is appended before 'Combined'. */
export function summarize(rows: StoreShiftRow[], config: ClientShiftConfig): ShiftSummary {
  const order = buildRegionOrder(config.regions, rows)

  const byRegion = new Map<string, Map<number, ShiftCell>>()
  for (const r of order) byRegion.set(r, new Map())
  const hoursSet = new Set<number>()
  const distinct = new Set<string>()

  const bump = (region: string, hours: number, shift: ShiftKey) => {
    const m = byRegion.get(region)!
    if (!m.has(hours)) m.set(hours, emptyCell())
    m.get(hours)![shift] += 1
  }

  for (const row of rows) {
    const h = bucketHours(row.hours)
    hoursSet.add(h)
    distinct.add(row.detachmentId)
    bump(row.region, h, row.shift)
    bump('Combined', h, row.shift)
  }

  const hoursPresent = Array.from(hoursSet).sort((a, b) => b - a)

  const regions: RegionSummary[] = order.map((region) => {
    const m = byRegion.get(region)!
    let total = 0
    for (const cell of m.values()) total += cell.day + cell.night
    return { region, byHours: m, totalPosts: total }
  })

  return {
    regions,
    hoursPresent,
    totalPosts: rows.length,
    distinctStores: distinct.size,
  }
}

/** Convenience: build rows + summary in one pass. */
export function computeShiftCount(
  input: ShiftCountInput[],
  config: ClientShiftConfig,
  idofsByDet?: Map<string, IdofEntry[]>,
  refDate?: string,
): {
  rows: StoreShiftRow[]
  summary: ShiftSummary
} {
  const rows = buildShiftRows(input, config, idofsByDet, refDate)
  return { rows, summary: summarize(rows, config) }
}
