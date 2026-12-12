// lib/deployment-stats/kpi-app-fill.ts
//
// The monthly auto-fill layer for the Departmental KPIs tab: which KPI rows
// the app can fill, from which daily metrics, on what basis — plus the pure
// aggregation that turns daily stat rows (and IDOF ledger entries) into
// monthly values. Client-safe: no supabase, no React, no server imports; the
// server loader in ./kpi-fill-load.ts feeds it and kpi-table.ts merges its
// output into the grid.
//
// THE MERGE RULE (owner ruling 2026-08-24): the sheet always wins. A month
// the department encoded keeps its sheet number — the app fills only blank
// months, and only months that have fully elapsed in PHT (the current month
// renders separately as a clearly-provisional month-to-date preview). The
// app-vs-sheet comparison lens exists precisely so per-row discrepancies can
// be investigated on the page instead of adjudicated up front.
//
// Facts the registry hard-codes (verified live 2026-08-24):
// - Movement-in dims partition its `total` exactly (Jun 403 / Jul 371), and
//   exit statuses (resigned/dismissed/backout/…) appear as ORIGINS — those
//   are re-applications, so "Deployed (new/re-apply)" = pipeline + exit-origin
//   dims, and "Back to duty" is defined as total − deployed so the two always
//   partition the total even if a dim the classification hasn't seen appears.
// - The sheet's Net Movement arithmetic is deployed + back_to_duty −
//   temp_perm_out − idof_total (reproduces every printed 2026 total exactly).
// - `idof_entries` has no import marker separating the Apr/May 2026 baseline
//   bulk load from real change requests, so the IDOF rollup starts 2026-06 —
//   the first month after the load, which the sheet still covers by hand.
// - Expired 201 is a month-end STOCK (the expired-documents backlog), read from
//   the same doc201_expired_history RPC the Expiring Files Overview table
//   shows: closed months are frozen there at month-end, so what lands here
//   matches that table; the current month is the provisional preview.
// - Weekly-import estimates (design 2026-10-30): the roster import carries no dates,
//   so its changes are SPREAD over the days since the previous import and kept as
//   fractions (`StatRow.estimated`). Monthly sums keep those fractions (4 dp, the
//   unit of the estimate) — rounding to the row's display precision happens only
//   at display (kpi-table.ts `formatKpiValue`), where any cell an estimate touches
//   reads ≈. A month that still holds a day no import has covered yet is
//   provisional (`awaitingMonths`). Exact months round exactly as before.
// - The sheet's turnover "new formula" is undocumented and no exits/headcount
//   candidate reproduces it (~5-8% off) — the app fills from Mar 2026 with its
//   own documented formula rather than rewriting history with a mismatched one.

import { IMPORT_FED_METRICS } from './covered'
import type { ImportStateRow, StatRow } from './types'

export type KpiFillBasis = 'sum' | 'avg' | 'month_end'

export type KpiFillTerm = {
  metricKey: string
  dim: string
  /** +1 adds, -1 subtracts (per day). Defaults to +1. */
  sign?: 1 | -1
}

export type KpiFillDef = {
  /** 'daily' reads deployment_stat_daily; 'idof' reads the IDOF ledger rollup;
   *  'doc201' reads the expired-documents monthly history. */
  source: 'daily' | 'idof' | 'doc201'
  /** daily: (metricKey, dim) terms; idof: dim 'increase' | 'decrease'; doc201:
   *  one term, metricKey 'doc201' with dim = the history doc_key. A day
   *  (or month, on idof) counts as observed when ANY term has a value —
   *  absent terms contribute 0 (flow semantics; a status that did not occur
   *  that day writes no row). */
  terms: KpiFillTerm[]
  basis: KpiFillBasis
  /** First eligible month ('YYYY-MM') — full months inside the reliable era. */
  fillFrom: string
  /** Same unit as the sheet series? false = the bases are incompatible
   *  (unmanned gap-days vs incident counts, beyond-12h every-extension vs
   *  Deployment's tally) — year totals must never blend the two eras. */
  comparable: boolean
  /** Stocks only: minimum observed days for a month's average to fill. */
  minObservedDays?: number
  /** One-line provenance, appended to the row's source note when filling. */
  fillNote: string
}

/** Movement-in origins that mean a NEW deployment or a re-application, not a
 *  return from temporary out. Verified to partition `movement_in.total`
 *  together with the remainder (which IS the back-to-duty definition). */
export const MOVEMENT_IN_NEW_REAPPLY_DIMS = [
  'for_interview',
  'for_ojt',
  'new_guard',
  'reserve',
  'resigned',
  'dismissed',
  'backout',
  'awol_permanent',
  'deceased',
] as const

const NEW_REAPPLY_TERMS: KpiFillTerm[] = MOVEMENT_IN_NEW_REAPPLY_DIMS.map((dim) => ({
  metricKey: 'movement_in',
  dim,
}))

const EXPIRED_201_FILL_NOTE =
  'App fill (Jan 2026 onward): expired documents of this type at month-end, from the Expiring Files expired-documents history — the same numbers as that table. Months before Jul 2026 are minimums (renewals made before 20 Jul 2026 were not recorded); closed months are frozen at month-end and never change.'

/** One Expired 201 sheet row → the history doc_key it reads. */
function expired201Fill(docKey: string): KpiFillDef {
  return {
    source: 'doc201',
    terms: [{ metricKey: 'doc201', dim: docKey }],
    basis: 'month_end',
    fillFrom: '2026-01',
    comparable: true,
    fillNote: EXPIRED_201_FILL_NOTE,
  }
}

export const KPI_APP_FILL: Record<string, KpiFillDef> = {
  'hr.active_guards': {
    source: 'daily',
    terms: [{ metricKey: 'guard_balance', dim: 'active_workforce' }],
    basis: 'month_end',
    fillFrom: '2026-05',
    comparable: true,
    fillNote:
      "App fill (May 2026 onward): month-end active workforce from the daily KPI snapshots — HR's own month-end reckoning ran ~80 lower; the lens shows the monthly average too.",
  },
  'deployment.unmanned_post.12_hours': {
    source: 'daily',
    terms: [{ metricKey: 'unmanned_post', dim: 'total_post' }],
    basis: 'sum',
    fillFrom: '2026-08',
    comparable: false,
    fillNote:
      'App fill (Aug 2026 onward): per-post fully-unmanned gap-days from the nightly sweep — a DIFFERENT UNIT from the sheet era (Jul 2026: 5 there vs 1,828 here), so year totals show the two eras separately.',
  },
  'deployment.unmanned_post.partial': {
    source: 'daily',
    terms: [{ metricKey: 'unmanned_post', dim: 'partial' }],
    basis: 'sum',
    fillFrom: '2026-08',
    comparable: false,
    fillNote:
      'App fill (Aug 2026 onward): partially-manned gap-days from the nightly sweep — a different unit from the sheet era; year totals show the two eras separately.',
  },
  'deployment.unmanned_post.total': {
    source: 'daily',
    terms: [
      { metricKey: 'unmanned_post', dim: 'total_post' },
      { metricKey: 'unmanned_post', dim: 'partial' },
    ],
    basis: 'sum',
    fillFrom: '2026-08',
    comparable: false,
    fillNote:
      'App fill (Aug 2026 onward): fully + partially unmanned gap-days from the nightly sweep — a different unit from the sheet era; year totals show the two eras separately.',
  },
  'deployment.beyond_12_hours_duty.total': {
    source: 'daily',
    terms: [{ metricKey: 'beyond_12h', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-05',
    comparable: false,
    fillNote:
      "App fill (May 2026 onward): every logged duty extension — ~5x Deployment's tally (Jul 2026: 1,596 vs a sheet-era-basis ~320), so year totals show the two eras separately. The three sub-rows stay sheet-encoded: they blend duration and reason, which the app keeps as two separate splits on the Operations tab.",
  },
  'deployment.demand.4_1': {
    source: 'daily',
    terms: [{ metricKey: 'lacking_relievers_4_1', dim: 'total' }],
    basis: 'avg',
    fillFrom: '2026-07',
    comparable: true,
    minObservedDays: 15,
    fillNote:
      "App fill (Jul 2026 onward): monthly average of the daily org-wide lacking-relievers figure at 4:1 — runs above Deployment's own monthly figure (it sums every detachment's shortfall daily).",
  },
  'deployment.demand.6_1': {
    source: 'daily',
    terms: [{ metricKey: 'lacking_relievers_6_1', dim: 'total' }],
    basis: 'avg',
    fillFrom: '2026-07',
    comparable: true,
    minObservedDays: 15,
    fillNote:
      "App fill (Jul 2026 onward): monthly average of the daily org-wide lacking-relievers figure at 6:1 — runs above Deployment's own monthly figure (it sums every detachment's shortfall daily).",
  },
  'deployment.net_movement.deployed_new_reapply': {
    source: 'daily',
    terms: NEW_REAPPLY_TERMS,
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): movements onto duty whose origin was the hiring pipeline (interview/OJT/new guard/reserve) or a prior exit status (a re-application) — the closest app grouping to this ledger line.',
  },
  'deployment.net_movement.back_to_duty': {
    source: 'daily',
    terms: [
      { metricKey: 'movement_in', dim: 'total', sign: 1 },
      ...NEW_REAPPLY_TERMS.map((t) => ({ ...t, sign: -1 as const })),
    ],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): all other movements onto duty — returns from leave, discipline and AWOL states (movement in minus the new/re-apply line, so the two always sum to the movement-in total).',
  },
  'deployment.net_movement.temp_perm_out': {
    source: 'daily',
    terms: [{ metricKey: 'movement_out', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): all movements off duty — to leave, discipline, or a permanent exit — from employee status transitions.',
  },
  'deployment.net_movement.idof_total': {
    source: 'idof',
    terms: [
      { metricKey: 'idof', dim: 'increase', sign: 1 },
      { metricKey: 'idof', dim: 'decrease', sign: -1 },
    ],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): net authorized heads from IDOF ledger entries starting in the month (increase minus decrease; an entry counts its peak day-of-week head count).',
  },
  'deployment.idof.increase': {
    source: 'idof',
    terms: [{ metricKey: 'idof', dim: 'increase' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): authorized heads added by IDOF ledger entries starting in the month (an entry counts its peak day-of-week head count). Starts Jun 2026 — earlier ledger months are dominated by the one-time baseline import.',
  },
  'deployment.idof.decrease': {
    source: 'idof',
    terms: [{ metricKey: 'idof', dim: 'decrease' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): authorized heads removed by IDOF ledger entries starting in the month (an entry counts its peak day-of-week head count).',
  },
  'deployment.idof.total': {
    source: 'idof',
    terms: [
      { metricKey: 'idof', dim: 'increase', sign: 1 },
      { metricKey: 'idof', dim: 'decrease', sign: -1 },
    ],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): increase minus decrease from the IDOF ledger (negative = net authorized-headcount loss).',
  },
  'deployment.backout': {
    source: 'daily',
    terms: [{ metricKey: 'backout', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote: 'App fill (Jun 2026 onward): status transitions into backout, summed over the month.',
  },
  'discipline.suspended': {
    source: 'daily',
    terms: [{ metricKey: 'suspension', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote: 'App fill (Jun 2026 onward): status transitions into suspended, summed over the month.',
  },
  'discipline.resigned.desirable': {
    source: 'daily',
    terms: [{ metricKey: 'resigned', dim: 'desirable' }],
    basis: 'sum',
    fillFrom: '2026-09',
    comparable: true,
    fillNote:
      'App fill (Sep 2026 onward — the "Desirable?" checkbox ships from 18 Aug 2026, so September is its first full month): resignations ticked desirable.',
  },
  'discipline.resigned.undesirable': {
    source: 'daily',
    terms: [{ metricKey: 'resigned', dim: 'undesirable' }],
    basis: 'sum',
    fillFrom: '2026-09',
    comparable: true,
    fillNote:
      'App fill (Sep 2026 onward — the "Desirable?" checkbox ships from 18 Aug 2026, so September is its first full month): resignations left unticked (= undesirable).',
  },
  'discipline.resigned.total': {
    source: 'daily',
    terms: [{ metricKey: 'resigned', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      "App fill (Jun 2026 onward): status transitions into resigned, summed over the month — counts differ from Discipline's own by a handful either way (date basis; e.g. Jun 2026: 29 here vs their 35).",
  },
  'discipline.dismissed.may_re_apply': {
    source: 'daily',
    terms: [{ metricKey: 'dismissed', dim: 'may_reapply' }],
    basis: 'sum',
    fillFrom: '2026-09',
    comparable: true,
    fillNote:
      'App fill (Sep 2026 onward — the "May re-apply?" checkbox ships from 24 Aug 2026, so September is its first full month): dismissals ticked may-re-apply.',
  },
  'discipline.dismissed.blacklisted': {
    source: 'daily',
    terms: [{ metricKey: 'dismissed', dim: 'blacklisted' }],
    basis: 'sum',
    fillFrom: '2026-09',
    comparable: true,
    fillNote:
      'App fill (Sep 2026 onward — the "May re-apply?" checkbox ships from 24 Aug 2026, so September is its first full month): dismissals left unticked (= blacklisted).',
  },
  'discipline.dismissed.total': {
    source: 'daily',
    terms: [{ metricKey: 'dismissed', dim: 'total' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      "App fill (Jun 2026 onward): status transitions into dismissed, summed over the month — counts differ from Discipline's own by a handful either way (date basis).",
  },
  'deployment.expired_201.nbi': expired201Fill('nbi_clearance'),
  'deployment.expired_201.police': expired201Fill('police_clearance'),
  'deployment.expired_201.barangay': expired201Fill('barangay_clearance'),
  'deployment.expired_201.neuro': expired201Fill('neuro_psych'),
  'deployment.expired_201.drugtest': expired201Fill('drug_test'),
  'discipline.awol_permanent': {
    source: 'daily',
    terms: [{ metricKey: 'awol_notice', dim: '4th' }],
    basis: 'sum',
    fillFrom: '2026-06',
    comparable: true,
    fillNote:
      'App fill (Jun 2026 onward): status transitions into AWOL permanent (the 4th notice), summed over the month.',
  },
}

// ── Derived fills ───────────────────────────────────────────────────────────
//
// Evaluated AFTER the base fill over the MERGED grid (sheet + app cells), in
// KPI_DERIVED_ORDER, so sheet months contribute and earlier derived rows feed
// later ones (turnover reads the grand total). `get` returns the merged value
// of (rowKey, 'YYYY-MM') or null.

export type KpiDerivedDef = {
  /** First eligible month, or null = any month (pure re-derivations of the
   *  row's own siblings may fill history; new formulas must not). */
  fillFrom: string | null
  /** Also compute a month-to-date preview? (Annualizing formulas must not.) */
  mtd: boolean
  compute: (get: (rowKey: string, month: string) => number | null, month: string) => number | null
  fillNote: string
}

export const KPI_DERIVED_ORDER = [
  'discipline.grand_total_permanent_out',
  'deployment.net_movement.total',
  'discipline.turnover_new_formula',
] as const

export const KPI_DERIVED_FILL: Record<(typeof KPI_DERIVED_ORDER)[number], KpiDerivedDef> = {
  'discipline.grand_total_permanent_out': {
    fillFrom: null,
    mtd: true,
    compute: (get, month) => {
      const resigned = get('discipline.resigned.total', month)
      const dismissed = get('discipline.dismissed.total', month)
      const awol = get('discipline.awol_permanent', month)
      if (resigned === null || dismissed === null || awol === null) return null
      return resigned + dismissed + awol
    },
    fillNote:
      "Derived: resigned + dismissed + AWOL permanent for the month (the sheet's own definition — it only ever printed year totals for this row). Fills every month where all three source rows have values, sheet or app.",
  },
  'deployment.net_movement.total': {
    fillFrom: '2026-06',
    mtd: true,
    compute: (get, month) => {
      const deployed = get('deployment.net_movement.deployed_new_reapply', month)
      const btd = get('deployment.net_movement.back_to_duty', month)
      const out = get('deployment.net_movement.temp_perm_out', month)
      const idof = get('deployment.net_movement.idof_total', month)
      if (deployed === null || btd === null || out === null || idof === null) return null
      return deployed + btd - out - idof
    },
    fillNote:
      "Derived (Jun 2026 onward): deployed + back to duty − temporary/permanent out − the IDOF net — the sheet's own ledger arithmetic (verified to reproduce every printed 2026 total).",
  },
  'discipline.turnover_new_formula': {
    fillFrom: '2026-03',
    mtd: false,
    compute: (get, month) => {
      const [yearStr, monthStr] = month.split('-')
      const monthsElapsed = Number(monthStr)
      let ytdExits = 0
      for (let m = 1; m <= monthsElapsed; m++) {
        const v = get('discipline.grand_total_permanent_out', `${yearStr}-${String(m).padStart(2, '0')}`)
        if (v === null) return null
        ytdExits += v
      }
      const headcount = get('hr.active_guards', month)
      if (headcount === null || headcount === 0) return null
      return Math.round(((ytdExits / monthsElapsed) * 12 * 100 * 10) / headcount) / 10
    },
    fillNote:
      "Derived (Mar 2026 onward): annualized year-to-date turnover — exits so far this year ÷ months elapsed × 12, over month-end active workforce. NOT Discipline's undocumented formula (which no exits/headcount candidate reproduces, ~5-8% off) — the lens shows the drift where both exist.",
  },
}

// ── Month helpers ───────────────────────────────────────────────────────────

/** 'YYYY-MM' of a 'YYYY-MM-DD' day string. */
export function monthOf(day: string): string {
  return day.slice(0, 7)
}

/** The most recent FULLY-elapsed month as of `today` (PHT 'YYYY-MM-DD') —
 *  i.e. the month before today's. */
export function lastElapsedMonthPHT(today: string): string {
  const year = Number(today.slice(0, 4))
  const month = Number(today.slice(5, 7))
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Float-dust removal for estimated sums: the estimate unit is 0.0001, so four
 *  decimals lose nothing (same as shape.ts `round4`). */
function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000
  return r === 0 ? 0 : r // never -0
}

// ── Daily-row aggregation ───────────────────────────────────────────────────

/** A day's value and the part of it that is estimated (≈, spread from a weekly roster import). */
type DailyCell = { value: number; estimated: number }

/** Per-(metricKey|dim|day) value with app taking priority over manual — the
 *  same source order mergeVal applies in the app era. The estimated share comes
 *  from the row that wins the day. */
function indexDaily(rows: StatRow[]): Map<string, DailyCell> {
  const byKey = new Map<string, DailyCell & { source: string }>()
  for (const row of rows) {
    if (row.source !== 'app' && row.source !== 'manual') continue
    const key = `${row.metric_key}|${row.dim}|${row.day}`
    const existing = byKey.get(key)
    if (!existing || (existing.source === 'manual' && row.source === 'app')) {
      byKey.set(key, { value: row.value, estimated: row.estimated ?? 0, source: row.source })
    }
  }
  const out = new Map<string, DailyCell>()
  for (const [key, entry] of byKey) out.set(key, { value: entry.value, estimated: entry.estimated })
  return out
}

/** The signed per-day value of a def's terms, or null when EVERY term is
 *  absent that day (flow semantics: an absent term on an observed day is 0).
 *  `hasEstimate` is true when any contributing term is (partly) estimated —
 *  a flag, not a sign: an estimated in minus an estimated out stays ≈. */
function dayValue(
  index: Map<string, DailyCell>,
  def: KpiFillDef,
  day: string,
): { value: number; hasEstimate: boolean } | null {
  let sum = 0
  let observed = false
  let hasEstimate = false
  for (const term of def.terms) {
    const cell = index.get(`${term.metricKey}|${term.dim}|${day}`)
    if (cell === undefined) continue
    observed = true
    sum += (term.sign ?? 1) * cell.value
    if (cell.estimated > 0) hasEstimate = true
  }
  return observed ? { value: sum, hasEstimate } : null
}

export type MonthlyAggregate = {
  value: number
  observedDays: number
  /** Last observed day of the month ('YYYY-MM-DD') — the month_end sample. */
  lastDay: string
  /** Present (true) only when a day that feeds `value` carries an estimated
   *  (≈) share — the value is then approximate. Omitted for exact months. */
  hasEstimate?: true
}

/** Aggregates one def's daily rows into per-month values. Months are keyed
 *  'YYYY-MM'; every month with at least one observed day appears — eligibility
 *  windows (fillFrom / elapsed / minObservedDays) are applied by the caller,
 *  because the lens wants the raw series too. */
export function aggregateDailyMonthly(rows: StatRow[], def: KpiFillDef): Record<string, MonthlyAggregate> {
  const index = indexDaily(rows)
  // Collect the observed days relevant to this def's terms.
  const daysByMonth = new Map<string, string[]>()
  const seenDays = new Set<string>()
  for (const key of index.keys()) {
    const [metricKey, dim, day] = key.split('|')
    if (!def.terms.some((t) => t.metricKey === metricKey && t.dim === dim)) continue
    if (seenDays.has(day)) continue
    seenDays.add(day)
    const month = monthOf(day)
    const list = daysByMonth.get(month)
    if (list) list.push(day)
    else daysByMonth.set(month, [day])
  }

  const out: Record<string, MonthlyAggregate> = {}
  for (const [month, days] of daysByMonth) {
    days.sort()
    let sum = 0
    let observedDays = 0
    let lastDay = ''
    let lastValue = 0
    let lastHasEstimate = false
    let anyEstimate = false
    for (const day of days) {
      const v = dayValue(index, def, day)
      if (v === null) continue
      observedDays++
      sum += v.value
      lastDay = day
      lastValue = v.value
      lastHasEstimate = v.hasEstimate
      if (v.hasEstimate) anyEstimate = true
    }
    if (observedDays === 0) continue
    // month_end reads one day only, so only that day's estimate matters; sum and
    // avg read every observed day.
    const approximate = def.basis === 'month_end' ? lastHasEstimate : anyEstimate
    // Exact months round to 2 dp exactly as before; an estimated month keeps its
    // fractions (4 dp) so the displayed ≈ figure is rounded once, at display.
    const keep = approximate ? round4 : round2
    const value = def.basis === 'sum' ? keep(sum) : def.basis === 'avg' ? keep(sum / observedDays) : lastValue
    out[month] = approximate ? { value, observedDays, lastDay, hasEstimate: true } : { value, observedDays, lastDay }
  }
  return out
}

// ── IDOF ledger rollup ──────────────────────────────────────────────────────

export type IdofEntryLite = {
  start_date: string
  request_type: string
  /** The seven day-of-week head counts (order irrelevant; nulls tolerated). */
  dowCounts: Array<number | null>
}

/** An entry's head magnitude: its peak day-of-week count. */
export function idofEntryHeads(entry: IdofEntryLite): number {
  let max = 0
  for (const c of entry.dowCounts) if (c !== null && c > max) max = c
  return max
}

/** Heads added/removed per start month. Returns the same monthly shape the
 *  daily aggregation does, keyed by pseudo metric 'idof' + dim. */
export function idofMonthly(entries: IdofEntryLite[]): Record<'increase' | 'decrease', Record<string, number>> {
  const out: Record<'increase' | 'decrease', Record<string, number>> = { increase: {}, decrease: {} }
  for (const entry of entries) {
    if (entry.request_type !== 'increase' && entry.request_type !== 'decrease') continue
    const month = monthOf(entry.start_date)
    const bucket = out[entry.request_type]
    bucket[month] = (bucket[month] ?? 0) + idofEntryHeads(entry)
  }
  return out
}

// ── Expired-documents history rollup ────────────────────────────────────────

/** One row of the doc201_expired_history RPC (month 'YYYY-MM'). */
export type ExpiredHistoryLite = {
  month: string
  doc_key: string
  expired_count: number
}

/** The history's month-end counts per month and doc_key. Only months the RPC
 *  returned rows for appear here; buildKpiAppMonthly zero-fills the rest of the
 *  eligible window when the query itself succeeded (an empty month — including
 *  a frozen empty snapshot — is a real zero, as the table and clipboard show). */
export function expiredHistoryMonthly(rows: ExpiredHistoryLite[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const r of rows) {
    const month = r.month.slice(0, 7)
    let byKey = out.get(month)
    if (!byKey) {
      byKey = new Map()
      out.set(month, byKey)
    }
    byKey.set(r.doc_key, (byKey.get(r.doc_key) ?? 0) + r.expired_count)
  }
  return out
}

// ── Putting it together ─────────────────────────────────────────────────────

/** Can this KPI row's app-filled number still change before the next roster
 *  import? Derived rows (net movement, grand total, turnover) are not asked:
 *  they inherit from the cells they read. */
export function kpiAwaitsImport(rowKey: string): boolean {
  const def = KPI_APP_FILL[rowKey]
  return def !== undefined && def.source === 'daily' && def.terms.some((t) => IMPORT_FED_METRICS.has(t.metricKey))
}

/** Months ('YYYY-MM') that hold at least one day no roster import has covered
 *  yet — the KPI table renders their app-filled cells provisional (italic). */
export function awaitingMonthsOf(importState: ReadonlyArray<Pick<ImportStateRow, 'day' | 'awaiting'>>): Record<string, true> {
  const out: Record<string, true> = {}
  for (const r of importState) if (r.awaiting) out[monthOf(r.day)] = true
  return out
}

export type KpiAppMonthly = {
  /** rowKey → month → app value, ONLY months eligible to fill or lens:
   *  month ≥ fillFrom, month ≤ lastElapsed, minObservedDays met. */
  values: Record<string, Record<string, number>>
  /** rowKey → current-month value so far (provisional preview), when any. */
  mtd: Record<string, number>
  /** rowKey → month → true, ONLY for filled months whose value includes an
   *  estimated (≈, weekly-import) share. Absent key / month = exact. Optional so
   *  hand-built fixtures need not carry it; buildKpiAppMonthly always sets it. */
  estimated?: Record<string, Record<string, boolean>>
  /** rowKey → true when the month-to-date value includes an estimated share. */
  mtdEstimated?: Record<string, boolean>
  /** month → true for every month that still has a day awaiting a roster import
   *  (from deployment_stat_import_state). Optional so hand-built fixtures need
   *  not carry it; buildKpiAppMonthly always sets it ({} = nothing awaiting). */
  awaitingMonths?: Record<string, true>
  /** True when a source could not be read, so some rows are blank rather than zero: today only the expired-documents
   *  history (the Expired 201 rows). Set by loadKpiAppFill; the cron reports it as degraded, the PDF route logs it. */
  partial?: boolean
  /** The current PHT month ('YYYY-MM') the mtd values belong to. */
  mtdMonth: string
  /** The most recent fully-elapsed month — "months fill when they end". */
  lastElapsedMonth: string
}

/**
 * Builds the app-side monthly series for every base-fill row. Derived rows
 * are NOT computed here — they need the merged (sheet-wins) grid, so
 * kpi-table.ts applies KPI_DERIVED_FILL after merging.
 */
export function buildKpiAppMonthly(
  dailyRows: StatRow[],
  idofEntries: IdofEntryLite[],
  today: string,
  /** The doc201_expired_history rows; `null`/omitted = the query FAILED, so the
   *  Expired 201 rows stay blank. An empty array is a successful query with no
   *  rows: every month in the window is a real zero. */
  expiredHistory: ExpiredHistoryLite[] | null = null,
  /** deployment_stat_import_state for the fill's range, projected to the two
   *  fields used here. Omitted / empty = nothing is awaiting an import. */
  importState: ReadonlyArray<Pick<ImportStateRow, 'day' | 'awaiting'>> = [],
): KpiAppMonthly {
  const lastElapsed = lastElapsedMonthPHT(today)
  const currentMonth = monthOf(today)
  const idof = idofMonthly(idofEntries)
  const expired = expiredHistory ? expiredHistoryMonthly(expiredHistory) : null

  const values: Record<string, Record<string, number>> = {}
  const mtd: Record<string, number> = {}
  const estimated: Record<string, Record<string, boolean>> = {}
  const mtdEstimated: Record<string, boolean> = {}

  for (const [rowKey, def] of Object.entries(KPI_APP_FILL)) {
    const perMonth: Record<string, number> = {}
    const estimatedMonths: Record<string, boolean> = {}

    if (def.source === 'idof') {
      // Ledger months: combine the signed dims.
      const months = new Set<string>()
      for (const term of def.terms) {
        for (const month of Object.keys(idof[term.dim as 'increase' | 'decrease'] ?? {})) months.add(month)
      }
      // A ledger month with entries on one side only is still observed — the
      // other side is genuinely zero. Months with NO entries at all stay
      // absent below and are filled as zero inside the eligible window: a
      // quiet ledger month means no IDOF changes were filed, not no data.
      for (const month of months) {
        let sum = 0
        for (const term of def.terms) {
          sum += (term.sign ?? 1) * (idof[term.dim as 'increase' | 'decrease'][month] ?? 0)
        }
        perMonth[month] = sum
      }
      for (let month = def.fillFrom; month <= lastElapsed; month = nextMonth(month)) {
        if (!(month in perMonth)) perMonth[month] = 0
      }
      if (currentMonth in perMonth) {
        mtd[rowKey] = perMonth[currentMonth]
      } else if (currentMonth >= def.fillFrom) {
        mtd[rowKey] = 0
      }
    } else if (def.source === 'doc201') {
      // Month-end stock: the history value IS the month's value (frozen
      // months never change; the current month is the live as-of-today
      // figure, previewed only).
      const docKey = def.terms[0].dim
      if (expired) {
        for (const [month, byKey] of expired) {
          const value = byKey.get(docKey) ?? 0
          if (month === currentMonth) {
            if (month >= def.fillFrom) mtd[rowKey] = value
            continue
          }
          perMonth[month] = value
        }
        // The query succeeded, so a month with no rows at all (no expired
        // documents of any type, or an empty frozen snapshot) is a real zero.
        for (let month = def.fillFrom; month <= lastElapsed; month = nextMonth(month)) {
          if (!(month in perMonth)) perMonth[month] = 0
        }
        if (!(rowKey in mtd) && currentMonth >= def.fillFrom) mtd[rowKey] = 0
      }
    } else {
      const monthly = aggregateDailyMonthly(dailyRows, def)
      for (const [month, agg] of Object.entries(monthly)) {
        if (month === currentMonth) {
          if (month >= def.fillFrom) {
            mtd[rowKey] = agg.value
            if (agg.hasEstimate) mtdEstimated[rowKey] = true
          }
          continue
        }
        if (def.minObservedDays && agg.observedDays < def.minObservedDays) continue
        perMonth[month] = agg.value
        if (agg.hasEstimate) estimatedMonths[month] = true
      }
    }

    // The eligibility window: never earlier than fillFrom, never later than
    // the last elapsed month.
    const eligible: Record<string, number> = {}
    const eligibleEstimated: Record<string, boolean> = {}
    for (const [month, value] of Object.entries(perMonth)) {
      if (month >= def.fillFrom && month <= lastElapsed) {
        eligible[month] = value
        if (estimatedMonths[month]) eligibleEstimated[month] = true
      }
    }
    values[rowKey] = eligible
    if (Object.keys(eligibleEstimated).length > 0) estimated[rowKey] = eligibleEstimated
  }

  return {
    values,
    mtd,
    estimated,
    mtdEstimated,
    awaitingMonths: awaitingMonthsOf(importState),
    mtdMonth: currentMonth,
    lastElapsedMonth: lastElapsed,
  }
}

function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`
}

/** The distinct daily metric keys the fill reads — the loader's query scope,
 *  kept literal so lint:wide-scope stays trivially satisfied. */
export function kpiFillDailyMetricKeys(): string[] {
  const keys = new Set<string>()
  for (const def of Object.values(KPI_APP_FILL)) {
    if (def.source !== 'daily') continue
    for (const term of def.terms) keys.add(term.metricKey)
  }
  return [...keys].sort()
}

/** First day the loader needs — the month before the earliest fillFrom is
 *  never read, so load from the earliest fillFrom's first day. */
export function kpiFillLoadFrom(): string {
  let min: string | null = null
  for (const def of Object.values(KPI_APP_FILL)) {
    if (def.source === 'doc201') continue // read through its own RPC window
    if (min === null || def.fillFrom < min) min = def.fillFrom
  }
  return `${min}-01`
}

/** First day of the expired-documents history window: the earliest doc201
 *  fillFrom, so the RPC covers exactly the months the fill can land. */
export function kpiFillDoc201From(): string {
  let min: string | null = null
  for (const def of Object.values(KPI_APP_FILL)) {
    if (def.source !== 'doc201') continue
    if (min === null || def.fillFrom < min) min = def.fillFrom
  }
  return `${min}-01`
}
