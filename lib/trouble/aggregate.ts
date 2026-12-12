// Pure aggregation for the Trouble layer. Date strings are 'YYYY-MM-DD' PHT
// calendar days and compare lexically === chronologically, so all windowing is
// string math (no Date tz traps). Week steps are Monday-anchored.

import {
  TROUBLE_CATEGORIES, CATEGORY_WEIGHTS_DEFAULT, CATEGORY_SECTION, type CategoryWeights,
  type TroubleAccess, type TroubleCategory, type TroubleEvent, type TroubleMode, type TroubleSite,
  type TroubleStepUnit, type TroublePinIndex,
} from './types'
import { addDaysPHT, mondayOfWeekPHT } from '@/lib/datetime/pht'

/** Categories the viewer may see given per-section access (PR9b). */
export function permittedCategories(access: TroubleAccess): TroubleCategory[] {
  return TROUBLE_CATEGORIES.filter((c) => access[CATEGORY_SECTION[c]])
}

// --- date helpers (PHT calendar-day strings; no tz math needed) ---

function monthKeyOf(date: string): string { return date.slice(0, 7) }

function addMonths(monthKey: string, n: number): string {
  const [y, m] = monthKey.split('-').map(Number)
  const total = y * 12 + (m - 1) + n
  const ny = Math.floor(total / 12)
  const nm = (total % 12) + 1
  return `${ny}-${String(nm).padStart(2, '0')}`
}

// Monday-anchored week start for a 'YYYY-MM-DD' (UTC noon → DOW stable, #5).
const mondayOf = mondayOfWeekPHT
const addDays = addDaysPHT

export function troubleStepKeys(events: TroubleEvent[], todayISO: string, unit: TroubleStepUnit): string[] {
  const dates = events.map((e) => e.date).filter(Boolean)
  if (unit === 'month') {
    const todayMonth = monthKeyOf(todayISO)
    const earliest = dates.length ? monthKeyOf(dates.reduce((a, b) => (a < b ? a : b))) : todayMonth
    const out: string[] = []
    for (let k = earliest; k <= todayMonth; k = addMonths(k, 1)) out.push(k)
    return out.length ? out : [todayMonth]
  }
  const todayWeek = mondayOf(todayISO)
  const earliest = dates.length ? mondayOf(dates.reduce((a, b) => (a < b ? a : b))) : todayWeek
  const out: string[] = []
  for (let k = earliest; k <= todayWeek; k = addDays(k, 7)) out.push(k)
  return out.length ? out : [todayWeek]
}

export function stepRange(stepKey: string, unit: TroubleStepUnit): { start: string; end: string } {
  if (unit === 'month') return { start: `${stepKey}-01`, end: `${stepKey}-31` }
  return { start: stepKey, end: addDays(stepKey, 6) }
}

export function eventsInWindow(
  events: TroubleEvent[],
  opts: { mode: TroubleMode; stepKey: string; unit: TroubleStepUnit },
): TroubleEvent[] {
  const { start, end } = stepRange(opts.stepKey, opts.unit)
  if (opts.mode === 'cumulative') return events.filter((e) => e.date <= end)
  return events.filter((e) => e.date >= start && e.date <= end)
}

function emptyByCategory(): Record<TroubleCategory, number> {
  return { critical: 0, biometric: 0, discipline: 0, awol_unverified: 0, awol: 0, awol_notice_sent: 0 }
}

export function applyWeights(byCategory: Partial<Record<TroubleCategory, number>>, weights: CategoryWeights): number {
  let sum = 0
  for (const c of TROUBLE_CATEGORIES) sum += (byCategory[c] ?? 0) * weights[c]
  return sum
}

export function dominantCategory(byCategory: Partial<Record<TroubleCategory, number>>, weights: CategoryWeights): TroubleCategory {
  let best: TroubleCategory = TROUBLE_CATEGORIES[0]
  let bestVal = -1
  for (const c of TROUBLE_CATEGORIES) {
    const v = (byCategory[c] ?? 0) * weights[c]
    if (v > bestVal) { bestVal = v; best = c } // ties → earliest in TROUBLE_CATEGORIES
  }
  return best
}

export function aggregateTroubleSites(
  events: TroubleEvent[],
  pinIndex: TroublePinIndex,
  weights: CategoryWeights,
): { sites: TroubleSite[]; unmappedCount: number } {
  type Acc = { name: string; lat: number; lng: number; byCategory: Record<TroubleCategory, number> }
  const acc = new Map<string, Acc>()
  let unmappedCount = 0

  for (const e of events) {
    // Resolve a location: detachment pin first, then own coords (critical), else unmapped.
    let key = e.detachmentId
    let info = key ? pinIndex.get(key) : undefined
    if (!info && e.lat != null && e.lng != null) {
      key = key ?? `own:${e.id}`
      info = { name: '(unlinked site)', lat: e.lat, lng: e.lng }
    }
    if (!key || !info) { unmappedCount++; continue }
    let a = acc.get(key)
    if (!a) { a = { name: info.name, lat: info.lat, lng: info.lng, byCategory: emptyByCategory() }; acc.set(key, a) }
    a.byCategory[e.category]++
  }

  const sites: TroubleSite[] = [...acc.entries()].map(([detachmentId, a]) => {
    const rawTotal = TROUBLE_CATEGORIES.reduce((s, c) => s + a.byCategory[c], 0)
    return {
      detachmentId, name: a.name, lat: a.lat, lng: a.lng,
      byCategory: a.byCategory,
      total: applyWeights(a.byCategory, weights),
      rawTotal,
      dominant: dominantCategory(a.byCategory, weights),
    }
  })
  return { sites, unmappedCount }
}

export function topTroubleSites(sites: TroubleSite[], n: number): TroubleSite[] {
  return [...sites].sort((a, b) => b.total - a.total || b.rawTotal - a.rawTotal).slice(0, n)
}

const BUBBLE_MIN = 8
const BUBBLE_MAX = 34

/** Area-proportional radius (sqrt scale) clamped to [MIN, MAX]. */
export function bubbleRadius(total: number, maxTotal: number): number {
  if (maxTotal <= 0 || total <= 0) return BUBBLE_MIN
  const t = Math.sqrt(total) / Math.sqrt(maxTotal)
  return Math.round(BUBBLE_MIN + t * (BUBBLE_MAX - BUBBLE_MIN))
}

/** Per-step RAW event count for one detachment (window per step) — the
 *  inline-SVG sparkline series in the top-sites panel (PR9b fold h). */
export function troubleSiteTrend(
  events: TroubleEvent[], detachmentId: string, steps: string[], unit: TroubleStepUnit,
): number[] {
  const mine = events.filter((e) => e.detachmentId === detachmentId)
  return steps.map((stepKey) => {
    const { start, end } = stepRange(stepKey, unit)
    return mine.reduce((n, e) => n + (e.date >= start && e.date <= end ? 1 : 0), 0)
  })
}
