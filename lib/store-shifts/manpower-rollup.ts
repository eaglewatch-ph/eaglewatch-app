import { guardNameLabel } from '@/lib/manpower/guard-name'
import type { IdofEntry } from '@/types/master-lists'
import {
  authorizedGdsForDate,
  authorizedHoursForDate,
  shiftHasPost,
  shiftHasPostInWeekFrom,
  countLedgerForStore,
  requiredGuardsForDate,
  idofCoversStore,
  isSavedCountStandIn,
  hoursBetween,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { buildRegionOrder, type ClientShiftConfig } from './clients'
import { distinctIdofHours } from './idof-basis'
import { windowFillState, type WindowFill } from './window-fill'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'

/**
 * Aggregate manpower rollup for a client's stores, layered on the canonical
 * IDOF helpers (`authorizedGdsForDate`, `shiftHasPost`) + the scheduled duty
 * windows. Produces:
 *   - scheduled man-hours (posts x window-hours)
 *   - Net Required Reliever per store + aggregate (daily authorized regular /
 *     work-rest ratio, per store — owner decision 2026-07-03; see netRequiredReliever)
 *   - IDOF-authorized post existence (for the basis toggle) + window↔IDOF drift
 *   - data-quality items (window/IDOF/DDO mismatches)
 *   - roster fill / vacancy from branch_guard_slots
 *
 * Pure: all "today" dates are passed in (refDate) so it stays deterministic.
 */

export interface DetachmentRollupInput {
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
  franchise_owner: string | null
  reliever_ratio: string | null
  shift_cutoff_time: string | null
  ddo_shift_hours: number | null
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
}

export interface GuardSlot {
  detachment_id: string
  slot_number: number
  guard_name: string | null
  guard_phone: string | null
  employee_id: string | null
}

export type ShiftKey = 'day' | 'night'
export type RegionOrCombined = string

/** "4:1" | "5:1" | "6:1" → 4 | 5 | 6 ; null/garbage → null. */
export function parseWorkRestRatio(ratio: string | null): number | null {
  if (!ratio) return null
  const m = ratio.match(/^\s*(\d+)\s*:\s*1\s*$/)
  const n = m ? Number(m[1]) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Net Required Reliever per shift — DAILY authorized *regular* (permanent)
 *  headcount ÷ work-rest ratio ("1 spare per N guards on a given day"). Owner
 *  decision 2026-07-03: this is a per-day basis, NOT the weekly sum the Roster
 *  doc §IV literally states (the doc wording is to be updated to match). Each
 *  store uses its own ratio; the aggregate sums per-store. */
export function netRequiredReliever(
  idofs: IdofEntry[],
  ratio: number | null,
  refDate: string,
): { ds: number; ns: number; total: number } {
  if (!ratio) return { ds: 0, ns: 0, total: 0 }
  const ds = authorizedGdsForDate(idofs, refDate, 'day', 'permanent') / ratio
  const ns = authorizedGdsForDate(idofs, refDate, 'night', 'permanent') / ratio
  return { ds, ns, total: ds + ns }
}

function windowHours(start: string | null, end: string | null): number | null {
  if (!start || !end) return null
  return Math.round(hoursBetween(start, end))
}

export type DqKind =
  | 'window_no_idof'
  | 'idof_no_window'
  | 'hours_drift'
  /** fallback-basis client: neither a duty window nor any IDOF entry */
  | 'no_idof'
  /** day-only client carries a live night-shift IDOF post */
  | 'night_idof_dayonly'
  /** IDOF-basis store whose rate differs from the client's data-derived dominant hours */
  | 'nonstandard_hours'

export interface DqItem {
  detId: string
  store: string
  region: string
  shift: ShiftKey
  kind: DqKind
  detail: string
  /** assigned SA(s) for this store — same `saByDet?.get(detId) ?? []`
   *  expression used for StoreRollup.saRefs, so the two can never disagree. */
  saRefs: SaRef[]
}

export interface StoreRollup {
  id: string
  name: string
  city: string | null
  region: string
  area: string | null   // raw detachments.area, pre-fold (for Region-3 sub-breakdown)
  /** assigned SA(s) — detachment_supervisors names (+ employee_id when
   *  resolved that way), sa_name_raw fallback (employeeId: null there — no
   *  supervisor row to attach an id to). Kept as an array: names are
   *  "Last, First M.", so a joined string can't be split back per person.
   *  Display = saRefs.map(r => r.name).join(', '). */
  saRefs: SaRef[]
  franchiseOwner: string | null
  relieverRatio: string | null
  /** brand derived by config.brandFor (PS); null when the client has no matcher */
  brand: string | null
  /** which data source backs this store's shift rows under the client's basis */
  basis: 'window' | 'idof' | 'none'
  dayHours: number | null      // window-based
  nightHours: number | null
  dayWindow: string | null
  nightWindow: string | null
  /** per-shift duty-window pair state (complete / half-typed / blank) — feeds window-coverage */
  windowState: Record<'day' | 'night', WindowFill>
  hasDayPostIdof: boolean
  hasNightPostIdof: boolean
  authDayToday: number
  authNightToday: number
  dayDrift: boolean            // window hours vs IDOF rate
  nightDrift: boolean
  netRelieverDs: number
  netRelieverNs: number
  netRelieverTotal: number
  authManHoursDay: number      // IDOF ledger hours on refDate (permanent)
  authManHoursNight: number
  /** REQUIRED posts on refDate (effective count ledger: IDOF, or saved counts + temporary delta; same as the McDo manpower page) */
  slotsTotal: number
  /** occupied line-guard slots (1-4); the reliever slot 5 is not a line post */
  slotsFilled: number
  /** max(0, slotsTotal - slotsFilled): an over-filled store never offsets another store's vacancy */
  vacancies: number
  /** every occupied slot row (incl. the reliever), sorted by slot */
  guards: { name: string; phone: string | null }[]
}

export interface ManHourCell { day: number; night: number; total: number }
export interface RelieverCell { ds: number; ns: number; total: number }

export interface ManpowerAgg {
  /** scheduled contracted man-hours/day (window posts × window hours) */
  manHours: { region: RegionOrCombined; cell: ManHourCell }[]
  manHoursTotal: number
  /** IDOF-authorized man-hours/day (permanent ledger hours on the date) — the
   *  billing-side cross-check against the scheduled window man-hours */
  authManHours: { region: RegionOrCombined; cell: ManHourCell }[]
  authManHoursTotal: number
  /** Net Required Reliever aggregated */
  relievers: { region: RegionOrCombined; cell: RelieverCell }[]
  relieverTotal: number
  relieverByRatio: { ratio: string; stores: number; reliever: number }[]
  /** roster fill: required posts / occupied line slots / Σ per-store vacancies */
  slotsTotal: number
  slotsFilled: number
  vacancies: number
  /** IDOF-authorized post existence counts (for the basis toggle), by region+shift */
  idofPosts: { region: RegionOrCombined; day: number; night: number }[]
}

export interface ManpowerRollup {
  perStore: StoreRollup[]
  dq: DqItem[]
  agg: ManpowerAgg
}

const TERMINATED = 'terminated'

type IdofBasisEntry = { detId: string; store: string; region: string; dsRates: number[]; nsRates: number[]; saRefs: SaRef[] }

export function computeManpowerRollup(
  detachments: DetachmentRollupInput[],
  idofsByDet: Map<string, IdofEntry[]>,
  slotsByDet: Map<string, GuardSlot[]>,
  refDate: string,
  config: ClientShiftConfig,
  saByDet?: Map<string, SaRef[]>,
  opts?: { includeTerminated?: boolean },
): ManpowerRollup {
  const perStore: StoreRollup[] = []
  const dq: DqItem[] = []

  const fallbackBasis = config.basis === 'windows-first-idof-fallback'
  /** per IDOF-basis store, the distinct authorized rates for each shift — feeds
   *  the dominant-hours post-pass below */
  const idofBasisRates: IdofBasisEntry[] = []

  for (const d of detachments) {
    if (d.status === TERMINATED && !opts?.includeTerminated) continue
    const region = config.regionForArea(d.area)
    const idofs = idofsByDet.get(d.id) ?? []
    const slots = slotsByDet.get(d.id) ?? []
    // Same expression as StoreRollup.saRefs below — dq items and the store
    // row can never disagree on who is assigned.
    const saRefs = saByDet?.get(d.id) ?? []
    const ratioN = parseWorkRestRatio(d.reliever_ratio)

    const dayHours = windowHours(d.duty_ds_start, d.duty_ds_end)
    const nightHours = windowHours(d.duty_ns_start, d.duty_ns_end)
    const hasDayWindow = dayHours != null
    const hasNightWindow = nightHours != null

    // Two row sets: the COUNT ledger (real rows + the saved-count stand-in for an active store no permanent IDOF covers,
    // CLAUDE.md invariant #3; the idofsByDet read has no date filter, so idofCoversStore(rows) is the whole-store answer)
    // feeds post presence, counts and the reliever; the REAL rows feed hours, rates, drift and the no-IDOF item.
    const countIdofs = countLedgerForStore(idofs, { id: d.id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, idofCoversStore(idofs))
    const hasStandIn = countIdofs.some(isSavedCountStandIn)
    const hasDayPostIdof = shiftHasPost(countIdofs, 'ds', refDate)
    const hasNightPostIdof = shiftHasPost(countIdofs, 'ns', refDate)

    const basis: StoreRollup['basis'] = (hasDayWindow || hasNightWindow)
      ? 'window'
      : (config.basis === 'windows-first-idof-fallback' && (hasDayPostIdof || hasNightPostIdof)) ? 'idof' : 'none'

    const authDayToday = authorizedGdsForDate(countIdofs, refDate, 'day', 'permanent')
    const authNightToday = authorizedGdsForDate(countIdofs, refDate, 'night', 'permanent')

    // window↔IDOF hours drift: the store has a window whose length differs from
    // the authorized IDOF hours rate for that shift.
    const dsRates = distinctIdofHours(idofs, 'day', refDate)
    const nsRates = distinctIdofHours(idofs, 'night', refDate)
    const dayDrift = hasDayWindow && dsRates.length > 0 && !(dsRates.length === 1 && dsRates[0] === dayHours)
    const nightDrift = hasNightWindow && nsRates.length > 0 && !(nsRates.length === 1 && nsRates[0] === nightHours)

    const rel = netRequiredReliever(countIdofs, ratioN, refDate)

    // Authorized man-hours = the permanent IDOF ledger on refDate (each line's own
    // hours × that weekday's count, clamped per shift) — the billing basis, same as
    // Manhour Deviation's daily Auth hours. Never the duty window: that is Scheduled.
    const authManHoursDay = authorizedHoursForDate(idofs, refDate, 'day')
    const authManHoursNight = authorizedHoursForDate(idofs, refDate, 'night')

    // A slot is filled iff its ROW exists (set_guard_slot deletes the row on clear). Never a name-or-phone test: the phone is hidden from an
    // SA of another client (#2448), and hiding it must not make the slot look vacant. A name-less row shows as "(no name)", never dropped.
    const filledSlots = slots
    // Roster fill is measured against the REQUIRED posts (the count ledger, as the McDo manpower page does), never against the
    // slot rows themselves (that made filled == total and every vacancy 0). Line slots 1-4 count; the reliever (5) is separate.
    const required = requiredGuardsForDate(countIdofs, refDate)
    const lineFilled = filledSlots.filter((s) => s.slot_number >= 1 && s.slot_number <= 4).length

    perStore.push({
      id: d.id,
      name: d.name,
      city: d.city,
      region,
      area: d.area ?? null,
      saRefs,
      franchiseOwner: d.franchise_owner,
      relieverRatio: d.reliever_ratio,
      brand: config.brandFor?.(d.name) ?? null,
      basis,
      dayHours,
      nightHours,
      dayWindow: hasDayWindow ? `${d.duty_ds_start!.slice(0, 5)}-${d.duty_ds_end!.slice(0, 5)}` : null,
      nightWindow: hasNightWindow ? `${d.duty_ns_start!.slice(0, 5)}-${d.duty_ns_end!.slice(0, 5)}` : null,
      windowState: { day: windowFillState(d.duty_ds_start, d.duty_ds_end), night: windowFillState(d.duty_ns_start, d.duty_ns_end) },
      hasDayPostIdof,
      hasNightPostIdof,
      authDayToday,
      authNightToday,
      dayDrift,
      nightDrift,
      netRelieverDs: rel.ds,
      netRelieverNs: rel.ns,
      netRelieverTotal: rel.total,
      authManHoursDay,
      authManHoursNight,
      slotsTotal: required,
      slotsFilled: lineFilled,
      vacancies: Math.max(0, required - lineFilled),
      guards: filledSlots
        .sort((a, b) => a.slot_number - b.slot_number)
        .map((s) => ({ name: guardNameLabel(s.guard_name), phone: s.guard_phone })),
    })

    // ---- data-quality items ----
    // Day-only client: hasNightPostIdof reads the whole Sunday-Saturday week, so a reduction filed mid-week would keep the
    // night post listed (with its Fix button) until Sunday. Gone = no night post on any of the seven days from refDate on;
    // seven, not the rest of the week, so a Monday-Friday post does not drop off the list on a Saturday.
    const nightPostGone = config.dayOnly && !shiftHasPostInWeekFrom(countIdofs, 'ns', refDate)
    // window present but IDOF says no post (phantom window / schedule drift)
    if (hasDayWindow && !hasDayPostIdof) dq.push({ detId: d.id, store: d.name, region, shift: 'day', kind: 'window_no_idof', detail: `Day shift times of ${dayHours}h saved but no authorized IDOF day post`, saRefs })
    if (hasNightWindow && !hasNightPostIdof) dq.push({ detId: d.id, store: d.name, region, shift: 'night', kind: 'window_no_idof', detail: `Night shift times of ${nightHours}h saved but no authorized IDOF night post`, saRefs })
    // IDOF says post but no window recorded (can't schedule hours)
    if (!hasDayWindow && hasDayPostIdof) dq.push({ detId: d.id, store: d.name, region, shift: 'day', kind: 'idof_no_window', detail: hasStandIn ? 'Authorized day post (saved guard count, no IDOF) but no day shift times saved' : `Authorized IDOF day post but no day shift times saved`, saRefs })
    if (!hasNightWindow && hasNightPostIdof && !nightPostGone) dq.push({ detId: d.id, store: d.name, region, shift: 'night', kind: 'idof_no_window', detail: hasStandIn ? 'Authorized night post (saved guard count, no IDOF) but no night shift times saved' : `Authorized IDOF night post but no night shift times saved`, saRefs })
    // window hours drift vs IDOF rate
    if (dayDrift) dq.push({ detId: d.id, store: d.name, region, shift: 'day', kind: 'hours_drift', detail: `Day shift times ${dayHours}h ≠ authorized IDOF ${dsRates.map((r) => `${r}h`).join(', ')}`, saRefs })
    if (nightDrift) dq.push({ detId: d.id, store: d.name, region, shift: 'night', kind: 'hours_drift', detail: `Night shift times ${nightHours}h ≠ authorized IDOF ${nsRates.map((r) => `${r}h`).join(', ')}`, saRefs })
    // NOTE: we intentionally do NOT flag ddo_shift_hours ≠ window — that column
    // is a flat, unreliable "12" everywhere, so it would fire on every 10h post
    // (pure cry-wolf noise). Window↔IDOF drift above is the real signal.

    // ---- config-driven DQ additions (spec §4.5) ----
    if (config.dayOnly && hasNightPostIdof && !nightPostGone) {
      dq.push({ detId: d.id, store: d.name, region, shift: 'night', kind: 'night_idof_dayonly', detail: 'Night-shift IDOF post on a day-only client', saRefs })
    }
    // Tests the REAL rows, so the nudge to file a guard order stays for a saved-count store (its copy says where the counts come from).
    // A saved-count store gets it on any client, windows-only ones included (#2385); a non-stand-in store only under the fallback basis.
    if (idofs.length === 0 && (hasStandIn || (fallbackBasis && basis === 'none'))) {
      dq.push({
        detId: d.id, store: d.name, region, shift: 'day', kind: 'no_idof',
        detail: hasStandIn ? "No IDOF entries — counts come from the store's saved guard counts" : 'No IDOF entries and no shift times — no authorization data',
        saRefs,
      })
    }
    if (fallbackBasis && basis === 'idof' && dsRates.length + nsRates.length > 0) {
      idofBasisRates.push({ detId: d.id, store: d.name, region, dsRates, nsRates, saRefs })
    }
  }

  // Dominant-hours anomaly on IDOF-basis stores: derive the client's dominant
  // rate PER SHIFT from the data (don't hard-code 12, §4.5) and flag departures.
  // Windowed stores are excluded — hours_drift already covers them. Night rates
  // on a day-only client are skipped: a night post there is already surfaced by
  // night_idof_dayonly, and its hours are moot for a day-only operation.
  if (idofBasisRates.length > 0) {
    const shiftsToCheck: ShiftKey[] = config.dayOnly ? ['day'] : ['day', 'night']
    for (const shift of shiftsToCheck) {
      const ratesOf = (s: IdofBasisEntry) => (shift === 'day' ? s.dsRates : s.nsRates)
      const pool = idofBasisRates.filter((s) => ratesOf(s).length > 0)
      if (pool.length === 0) continue
      const freq = new Map<number, number>()
      for (const s of pool) for (const r of ratesOf(s)) freq.set(r, (freq.get(r) ?? 0) + 1)
      // ties favour the higher rate — arbitrary but deterministic
      const dominant = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0]
      for (const s of pool) {
        const rates = ratesOf(s)
        if (rates.length === 1 && rates[0] === dominant) continue
        dq.push({
          detId: s.detId, store: s.store, region: s.region, shift,
          kind: 'nonstandard_hours',
          detail: `IDOF ${rates.map((r) => `${r}h`).join(', ')} ≠ dominant ${dominant}h`,
          saRefs: s.saRefs,
        })
      }
    }
  }

  return { perStore, dq, agg: aggregate(perStore, config) }
}

function aggregate(perStore: StoreRollup[], config: ClientShiftConfig): ManpowerAgg {
  const order: RegionOrCombined[] = buildRegionOrder(config.regions, perStore)
  const mkMH = () => new Map<RegionOrCombined, ManHourCell>(order.map((r) => [r, { day: 0, night: 0, total: 0 }]))
  const mkRel = () => new Map<RegionOrCombined, RelieverCell>(order.map((r) => [r, { ds: 0, ns: 0, total: 0 }]))
  const mkIdof = () => new Map<RegionOrCombined, { day: number; night: number }>(order.map((r) => [r, { day: 0, night: 0 }]))

  const mh = mkMH()
  const amh = mkMH()
  const rel = mkRel()
  const idof = mkIdof()
  const byRatio = new Map<string, { stores: number; reliever: number }>()
  let slotsTotal = 0
  let slotsFilled = 0
  let vacancies = 0

  for (const s of perStore) {
    // scheduled man-hours (window basis)
    for (const region of [s.region, 'Combined'] as RegionOrCombined[]) {
      const c = mh.get(region)!
      if (s.dayHours != null) { c.day += s.dayHours; c.total += s.dayHours }
      if (s.nightHours != null) { c.night += s.nightHours; c.total += s.nightHours }
      const ac = amh.get(region)!
      ac.day += s.authManHoursDay; ac.night += s.authManHoursNight; ac.total += s.authManHoursDay + s.authManHoursNight
      const rc = rel.get(region)!
      rc.ds += s.netRelieverDs; rc.ns += s.netRelieverNs; rc.total += s.netRelieverTotal
      const ic = idof.get(region)!
      if (s.hasDayPostIdof) ic.day += 1
      if (s.hasNightPostIdof) ic.night += 1
    }
    // Under the fallback basis, a store with no authorization data at all is
    // excluded from the ratio grouping rather than counted as zeros (§4.3).
    if (!(config.basis === 'windows-first-idof-fallback' && s.basis === 'none')) {
      const key = s.relieverRatio ?? '(none)'
      if (!byRatio.has(key)) byRatio.set(key, { stores: 0, reliever: 0 })
      const rr = byRatio.get(key)!
      rr.stores += 1; rr.reliever += s.netRelieverTotal
    }
    slotsTotal += s.slotsTotal
    slotsFilled += s.slotsFilled
    vacancies += s.vacancies
  }

  const round2 = (n: number) => Math.round(n * 100) / 100

  return {
    manHours: order.map((region) => ({ region, cell: mh.get(region)! })),
    manHoursTotal: mh.get('Combined')!.total,
    authManHours: order.map((region) => ({ region, cell: amh.get(region)! })),
    authManHoursTotal: amh.get('Combined')!.total,
    relievers: order.map((region) => {
      const c = rel.get(region)!
      return { region, cell: { ds: round2(c.ds), ns: round2(c.ns), total: round2(c.total) } }
    }),
    relieverTotal: round2(rel.get('Combined')!.total),
    relieverByRatio: [...byRatio.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([ratio, v]) => ({ ratio, stores: v.stores, reliever: round2(v.reliever) })),
    slotsTotal,
    slotsFilled,
    vacancies,
    idofPosts: order.map((region) => ({ region, ...idof.get(region)! })),
  }
}
