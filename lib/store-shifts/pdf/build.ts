// lib/store-shifts/pdf/build.ts
// Pure row-builder for the Stores-summary PDF. Keeps the Document JSX dumb
// (eaglewatch-pdf-rendering rule: test the data-builder, not the render).
import type { ShiftRollup } from '../load-shift-rollup'
import type { ClientShiftConfig } from '../clients'
import { temporaryNote, closedStoresNote, summaryCoverageNote } from '../auth-labels'
import { mergeManHourRows } from '../man-hour-rows'
import { windowCoverage, describeCoverage, formatCoverageNote } from '../window-coverage'
import { filterStores, DEFAULT_STORE_FILTERS, type StoreListFilters } from '../store-filters'

/** The stores a caller already picked with its own predicate (the Territories list), replacing the Dashboard filters. */
export interface StoreSelection {
  ids: ReadonlySet<string>
  /** Store id -> the SA column, as the caller's screen names it (the McDonald's PDF; Planet Sports has no SA column). */
  saText: ReadonlyMap<string, string>
  /** What was filtered, in words; null = nothing. */
  filterDesc: string | null
}

export interface StoresPdfData {
  /** TODAY — scheduled windows, roster and the KPI strip. */
  refDate: string
  /** the IDOF ledger date the Authorized columns / relievers / reconciliation are computed for */
  authAsOf: string
  authIsToday: boolean
  totals: {
    posts: number
    /** Stores with a post (distinct stores behind the posts). */
    stores: number
    /** Every non-terminated store in the list, unfiltered — the denominator of "Stores with a post". */
    storesListed: number
    day: number
    night: number
    manHours: number
    relievers: string
    vacancies: number
    slots: string
  }
  matrix: Array<{ region: string; hours: number; shift: 'Dayshift' | 'Nightshift'; count: number; regionTotal: number | null }>
  manHours: Array<{ region: string; scheduled: number; authorized: number; delta: number; weekly: number }>
  relievers: Array<{ region: string; day: string; night: string; total: string }>
  recon: Array<{ region: string; schedDay: number; idofDay: number; schedNight: number; idofNight: number }>
  stores: Array<{ name: string; city: string; region: string; sa: string; day: string; night: string; relievers: string; coverage: string; flags: string }>
  dq: Array<{ store: string; region: string; detail: string }>
  /** Describes exactly what the STORE LIST + DQ list below were filtered to,
   *  and reminds the reader the summary tables above are NOT filtered (they
   *  are whole-client aggregates computed upstream — filtering them here
   *  would silently mix two different denominators on one page). Null when
   *  no filter is active. */
  filterNote: string | null
  /** temporary IDOF lines left out of the Authorized figures (null when none) */
  tempNote: string | null
  coverageNote: string | null
  /** closed-since / undated-closed stores note — only on a past as-of date (null otherwise) */
  closedNote: string | null
}

const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''))

/** Human-readable description of an active filter set, for `filterNote`.
 *  Mirrors the filter vocabulary in store-filters.ts; omits any dimension
 *  left at its default. */
function describeFilters(f: StoreListFilters): string | null {
  const parts: string[] = []
  if (f.region !== 'all') parts.push(f.region)
  if (f.shift !== 'all') parts.push(f.shift === 'day' ? 'Day shift' : 'Night shift')
  if (f.hours !== 'all') parts.push(`${f.hours} Hrs`)
  if (f.sa === 'none') parts.push('No SA assigned')
  else if (f.sa !== 'all') parts.push(`SA: ${f.sa}`)
  if (f.issuesOnly) parts.push('Issues only')
  if (f.noWindowOnly) parts.push('No duty window')
  if (f.q.trim()) parts.push(`Search: "${f.q.trim()}"`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function buildStoresPdfData(
  roll: ShiftRollup,
  config: ClientShiftConfig,
  filters: StoreListFilters = DEFAULT_STORE_FILTERS,
  selection?: StoreSelection,
): StoresPdfData {
  // Scheduled figures (windows, roster) are TODAY's; the Authorized columns, relievers and the IDOF side of the
  // reconciliation read the as-of view (`roll.auth`, which IS today's when no date was asked for).
  const { summary, agg, auth, perStore, dq } = roll
  const regionLabel = (r: string) => config.regionLabel?.(r) ?? r
  const totalStoreCount = perStore.length

  const matrix: StoresPdfData['matrix'] = summary.regions.flatMap((reg) => {
    const rows = summary.hoursPresent.flatMap((h) => {
      const c = reg.byHours.get(h) ?? { day: 0, night: 0 }
      return [
        { region: regionLabel(reg.region), hours: h, shift: 'Dayshift' as const, count: c.day, regionTotal: null as number | null },
        { region: regionLabel(reg.region), hours: h, shift: 'Nightshift' as const, count: c.night, regionTotal: null as number | null },
      ]
    })
    if (rows.length > 0) rows[0].regionTotal = reg.totalPosts
    return rows
  })

  // Rows = union of today's regions and the as-of cohort's (a closed-since store can sit in a region no current store does).
  const manHours = mergeManHourRows(config.regions, agg.manHours, auth.authManHours).map((m) => {
    const authorized = Math.round(m.authorized.total)
    return {
      region: regionLabel(m.region),
      scheduled: m.scheduled.total,
      authorized,
      delta: m.scheduled.total - authorized,
      weekly: m.scheduled.total * 7,
    }
  })

  const relievers = auth.relievers.map((r) => ({
    region: regionLabel(r.region), day: fmt1(r.cell.ds), night: fmt1(r.cell.ns), total: fmt1(r.cell.total),
  }))

  // Weekly presence — schedules are not per weekday, so the reconciliation keeps the week (spec §6).
  const recon = auth.idofPostsWeek.map((ip) => {
    const sched = summary.regions.find((r) => r.region === ip.region)
    let schedDay = 0, schedNight = 0
    for (const c of sched?.byHours.values() ?? []) { schedDay += c.day; schedNight += c.night }
    return { region: regionLabel(ip.region), schedDay, idofDay: ip.day, schedNight, idofNight: ip.night }
  })

  // Store list + DQ list are filtered to whatever the caller is currently
  // looking at — same helpers the client uses (`filterStores`/`storeHasIssue`
  // via issuesOnly), so a filtered PDF export always matches the on-screen
  // list exactly. The summary tables above (matrix/manHours/relievers/recon)
  // are deliberately NOT filtered — see StoresPdfData.filterNote.
  const cov = windowCoverage(perStore, dq, config)
  const coverageDesc = describeCoverage(cov, { isToday: auth.isToday })
  const filteredStores = selection ? perStore.filter((s) => selection.ids.has(s.id)) : filterStores(perStore, dq, filters, cov.problem)
  const filteredIds = new Set(filteredStores.map((s) => s.id))
  const filteredDq = dq.filter((d) => filteredIds.has(d.detId))

  const stores = filteredStores.map((s) => {
    const vac = s.slotsTotal > 0 && s.slotsFilled < s.slotsTotal
    const flags = [
      (s.dayDrift || s.nightDrift) && 'drift',
      vac && 'vacancy',
      s.relieverRatio,
    ].filter(Boolean).join(' · ')
    return {
      name: s.name,
      city: s.city ?? '—',
      region: s.region,
      sa: (selection ? selection.saText.get(s.id) : s.saRefs.map((r) => r.name).join(', ')) || '—',
      day: s.dayHours != null ? `${s.dayHours}h ${s.dayWindow ?? ''}`.trim() : '—',
      night: s.nightHours != null ? `${s.nightHours}h ${s.nightWindow ?? ''}`.trim() : '—',
      relievers: fmt1(s.netRelieverTotal),
      coverage: s.slotsTotal === 0 && s.slotsFilled === 0 ? '—' : `${s.slotsFilled}/${s.slotsTotal}`,
      flags,
    }
  })

  const filterDesc = selection ? selection.filterDesc : describeFilters(filters)
  const filterNote = filterDesc
    ? `Store list filtered — ${filterDesc} · ${filteredStores.length} of ${totalStoreCount} stores. ${summaryCoverageNote(auth, totalStoreCount)}`
    : null

  return {
    refDate: roll.refDate,
    authAsOf: auth.asOf,
    authIsToday: auth.isToday,
    totals: {
      posts: summary.totalPosts,
      stores: summary.distinctStores,
      storesListed: totalStoreCount,
      day: roll.dayPosts,
      night: roll.nightPosts,
      manHours: agg.manHours.find((m) => m.region === 'Combined')?.cell.total ?? 0,
      relievers: fmt1(agg.relieverTotal),
      vacancies: agg.vacancies,
      slots: `${agg.slotsFilled}/${agg.slotsTotal}`,
    },
    matrix,
    manHours,
    relievers,
    recon,
    stores,
    dq: filteredDq.map((d) => ({ store: d.store, region: d.region, detail: d.detail })),
    filterNote,
    tempNote: temporaryNote(auth.temporary),
    coverageNote: formatCoverageNote(coverageDesc),
    closedNote: auth.isToday ? null : closedStoresNote(auth.closedSince, auth.undatedClosed, auth.closedPeriod),
  }
}
