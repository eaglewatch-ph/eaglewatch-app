// lib/store-shifts/pdf/build-ps.ts
// Pure row-builder for the Planet Sports Stores-summary PDF. PS is day-only and
// fallback-basis, so the matrix is Brand × Area (not hours × shift) and store
// rows carry authorized-today + basis (window hours are mostly absent). Keeps
// the Document JSX dumb (eaglewatch-pdf-rendering rule: test the data-builder).
import type { ShiftRollup } from '../load-shift-rollup'
import type { ClientShiftConfig } from '../clients'
import type { BrandMatrix } from '../brand-matrix'
import type { StoreSelection } from './build'
import { temporaryNote, closedStoresNote, summaryCoverageNote } from '../auth-labels'
import { mergeManHourRows } from '../man-hour-rows'
import { windowCoverage, describeCoverage, formatCoverageNote } from '../window-coverage'
import { filterPsStores, DEFAULT_PS_FILTERS, type PsStoreListFilters } from '../ps-store-filters'

const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''))
const BASIS_LABEL: Record<'window' | 'idof' | 'none', string> = { window: 'Window', idof: 'IDOF', none: 'No data' }

export interface PsStoresPdfData {
  /** TODAY — windows, roster, the KPI strip and the store list. */
  refDate: string
  /** the IDOF ledger date the Brand × Area matrix, man-hours and relievers tables are computed for */
  authAsOf: string
  authIsToday: boolean
  totals: {
    posts: number
    /** Stores with a post (distinct stores behind the posts). */
    stores: number
    /** Every non-terminated store in the list, unfiltered — the denominator of "Stores with a post". */
    storesListed: number
    authManHours: number
    relievers: string
    vacancies: number
    slots: string
  }
  matrixAreas: string[]
  matrixRows: Array<{ brand: string; cells: number[]; total: number; siteCount: number }>
  matrixFooter: { cells: number[]; grandTotal: number; totalSites: number }
  manHours: Array<{ region: string; scheduled: number; authorized: number; delta: number }>
  relievers: Array<{ region: string; total: string }>
  stores: Array<{ name: string; city: string; region: string; brand: string; authorized: number; basis: string; relievers: string; coverage: string }>
  dq: Array<{ store: string; region: string; detail: string }>
  /** Describes exactly what the STORE LIST + DQ list below were filtered to,
   *  and reminds the reader the Brand×Area matrix / man-hours / reliever
   *  tables above are NOT filtered (they are whole-client aggregates
   *  computed upstream — filtering them here would silently mix two
   *  different denominators on one page). Null when no filter is active. */
  filterNote: string | null
  /** temporary IDOF lines left out of the Authorized figures (null when none) */
  tempNote: string | null
  coverageNote: string | null
  /** closed-since / undated-closed stores note — only on a past as-of date (null otherwise) */
  closedNote: string | null
}

/** Human-readable description of an active filter set, for `filterNote`.
 *  Mirrors the filter vocabulary in ps-store-filters.ts; omits any dimension
 *  left at its default. */
function describePsFilters(f: PsStoreListFilters): string | null {
  const parts: string[] = []
  if (f.area !== 'all') parts.push(f.area)
  if (f.brand !== 'all') parts.push(f.brand)
  if (f.sa === 'none') parts.push('No SA assigned')
  else if (f.sa !== 'all') parts.push(`SA: ${f.sa}`)
  if (f.issuesOnly) parts.push('Issues only')
  if (f.noWindowOnly) parts.push('No duty window')
  if (f.q.trim()) parts.push(`Search: "${f.q.trim()}"`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function buildPsStoresPdfData(
  roll: ShiftRollup,
  matrix: BrandMatrix,
  config: ClientShiftConfig,
  filters: PsStoreListFilters = DEFAULT_PS_FILTERS,
  selection?: StoreSelection,
): PsStoresPdfData {
  // KPI strip + store list stay TODAY's (like the on-screen tiles and list); the Brand × Area matrix (built by the
  // caller from the as-of view), the Authorized man-hours column and relievers read `roll.auth`.
  const { summary, agg, auth, perStore, dq } = roll
  const regionLabel = (r: string) => config.regionLabel?.(r) ?? r
  const authCombined = agg.authManHours.find((m) => m.region === 'Combined')?.cell.total ?? 0
  const totalStoreCount = perStore.length

  const matrixRows = matrix.rows.map((r) => ({
    brand: r.brand,
    cells: matrix.areas.map((a) => r.cells[a] ?? 0),
    total: r.total,
    siteCount: r.siteCount,
  }))

  // Rows = union of today's regions and the as-of cohort's (a closed-since store can sit in a region no current store does).
  const manHours = mergeManHourRows(config.regions, agg.manHours, auth.authManHours).map((m) => {
    const authorized = Math.round(m.authorized.total)
    return { region: regionLabel(m.region), scheduled: m.scheduled.total, authorized, delta: m.scheduled.total - authorized }
  })

  const relievers = auth.relievers.map((r) => ({ region: regionLabel(r.region), total: fmt1(r.cell.total) }))

  // Store list + DQ list are filtered to whatever the caller is currently
  // looking at — same helper the client uses (`filterPsStores`) — so a
  // filtered PDF export always matches the on-screen list exactly. The
  // Brand×Area matrix / man-hours / reliever tables above are deliberately
  // NOT filtered — see PsStoresPdfData.filterNote.
  const cov = windowCoverage(perStore, dq, config)
  const coverageDesc = describeCoverage(cov, { isToday: auth.isToday })
  const filteredStores = selection ? perStore.filter((s) => selection.ids.has(s.id)) : filterPsStores(perStore, filters, cov.problem)
  const filteredIds = new Set(filteredStores.map((s) => s.id))
  const filteredDq = dq.filter((d) => filteredIds.has(d.detId))

  const stores = filteredStores.map((s) => ({
    name: s.name,
    city: s.city ?? '—',
    region: s.region,
    brand: s.brand ?? 'Other',
    authorized: s.authDayToday + s.authNightToday,
    basis: BASIS_LABEL[s.basis],
    relievers: fmt1(s.netRelieverTotal),
    coverage: s.slotsTotal === 0 && s.slotsFilled === 0 ? '—' : `${s.slotsFilled}/${s.slotsTotal}`,
  }))

  const filterDesc = selection ? selection.filterDesc : describePsFilters(filters)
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
      authManHours: Math.round(authCombined),
      relievers: fmt1(agg.relieverTotal),
      vacancies: agg.vacancies,
      slots: `${agg.slotsFilled}/${agg.slotsTotal}`,
    },
    matrixAreas: matrix.areas,
    matrixRows,
    matrixFooter: { cells: matrix.areas.map((a) => matrix.areaTotals[a] ?? 0), grandTotal: matrix.grandTotal, totalSites: matrix.totalSites },
    manHours,
    relievers,
    stores,
    dq: filteredDq.map((d) => ({ store: d.store, region: d.region, detail: d.detail })),
    filterNote,
    tempNote: temporaryNote(auth.temporary),
    coverageNote: formatCoverageNote(coverageDesc),
    closedNote: auth.isToday ? null : closedStoresNote(auth.closedSince, auth.undatedClosed, auth.closedPeriod),
  }
}
