// The Guard UIR History page and its CSV export read ONE guard's UIRs through the same scope and the same filters; this is
// the single place both build them, so the file can never hold a row the page would not show.
import type { SaAccess } from '@/lib/auth'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { coveredDetachmentIdsForClient, scopeOrWithCovered } from '@/lib/uir/coverage-scope'
import { buildSaScopeOr } from '@/lib/uir/queue-filters'
import { lateFilingMarker } from '@/lib/uir/late-filing'
import { phtDateOf, phtDayBoundsUtc, monthBoundsPHT } from '@/lib/datetime/pht'
import { UUID_RE } from '@/lib/uuid'

export const HISTORY_PAGE_SIZE = 25

export const HISTORY_STATUSES = ['all', 'approved', 'pending', 'revision', 'late'] as const
export type HistoryStatus = (typeof HISTORY_STATUSES)[number]

export type HistoryFilters = {
  status: HistoryStatus
  /** YYYY-MM (PHT), the month of `incident_date`. */
  month: string | null
  /** A detachment id. */
  det: string | null
}

/** The viewer fields the scope needs (an `SaAccess`, see resolveHistoryViewer). Admins read every UIR; everyone else only their
 *  scope and the sites they cover. */
export type HistoryViewer = {
  isAdmin: boolean
  headClientIds: string[]
  ownStoreIds: string[]
  ownDetachmentIds: string[]
  /** Detachments the viewer covers (temporarily) where this guard has UIRs. */
  coveredDetachmentIds?: readonly string[]
}

/**
 * The viewer for one guard's history: the access plus the covered detachments worth asking about. RLS ("guard_uirs: read scoped")
 * decides each row, the window's dates included, so no date filter here. The `.or` list is narrowed to sites where this guard has
 * UIRs, so it grows with the guard's sites, not with the viewer's coverage history (h12). Read only: coverers never edit. Never
 * rejects: a failed read leaves the own scope and says so (`coverageFailed`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveHistoryViewer(supabase: any, access: SaAccess, guardId: string): Promise<{ viewer: HistoryViewer; coverageFailed: boolean }> {
  if (access.isAdmin) return { viewer: access, coverageFailed: false }
  const cov = await loadViewerCoverageWindows(supabase, access.userId) // logs its own failure
  if (!cov.ok) return { viewer: access, coverageFailed: true }
  const covered = coveredDetachmentIdsForClient(cov.windows, {
    clientDetachmentIds: cov.windows.map((w) => w.detachmentId), ownDetachmentIds: access.detachmentIds,
  })
  if (covered.length === 0) return { viewer: access, coverageFailed: false }
  try {
    const rows = await fetchAllRows<{ id: string; detachment_id: string | null }>(
      () => supabase.from('guard_uirs').select('id, detachment_id').eq('guard_id', guardId).is('deleted_at', null),
    )
    const guardSites = new Set(rows.map((r) => r.detachment_id))
    return { viewer: { ...access, coveredDetachmentIds: covered.filter((id) => guardSites.has(id)) }, coverageFailed: false }
  } catch (error) {
    console.error('[uir-history] covered sites read failed', { guardId, error })
    return { viewer: access, coverageFailed: true }
  }
}

/** Columns the table and the CSV show. `stores!store_id` / `detachments!detachment_id` name the one FK each (h26). */
export const HISTORY_ROW_SELECT =
  'id, uir_ref, incident_date, created_at, filed_at, review_status, risk_category, incident_type, store_id, stores!store_id(name), detachment_id, detachments!detachment_id(name)'

/** The lean read behind the "Filed late" count, the month and detachment pickers. */
export const HISTORY_LEAN_SELECT = 'id, incident_date, created_at, filed_at, detachment_id, detachments!detachment_id(name)'

export type HistoryRow = {
  id: string
  uir_ref: string | null
  incident_date: string | null
  created_at: string | null
  filed_at: string | null
  review_status: string | null
  risk_category: string | null
  incident_type: string | null
  store_id: string | null
  stores: { name: string } | null
  detachment_id: string | null
  detachments: { name: string } | null
}

export type HistoryLeanRow = {
  id: string
  incident_date: string | null
  created_at: string | null
  filed_at: string | null
  detachment_id: string | null
  detachments: { name: string } | null
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** Strict reads of `status`, `uirMonth` and `det`: anything else means "no filter" (a hand-edited link never reaches a query). */
export function parseHistoryFilters(get: (key: string) => string | undefined): HistoryFilters {
  const rawStatus = get('status')
  const status = (HISTORY_STATUSES as readonly string[]).includes(rawStatus ?? '') ? (rawStatus as HistoryStatus) : 'all'
  const rawMonth = get('uirMonth')
  // The year is bounded: monthBoundsPHT of year 9999 rolls into a year the ISO string cannot print.
  const month = rawMonth && MONTH_RE.test(rawMonth) && rawMonth >= '2000-01' && rawMonth <= '2099-12' ? rawMonth : null
  const rawDet = get('det')
  const det = rawDet && UUID_RE.test(rawDet) ? rawDet.toLowerCase() : null
  return { status, month, det }
}

export function parseHistoryPage(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(n) && n >= 1 ? n : 1
}

/** The viewer's scope on one guard's UIRs: an admin reads all, anyone else the stores / detachments / clients they hold plus the
 *  detachments they cover. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function scopeHistoryQuery(q: any, viewer: HistoryViewer) {
  // Match by EITHER store or detachment (a UIR filed against a detachment has store_id NULL); ordinary assignments by id
  // and a head SA's whole client on client_id (buildSaScopeOr); an empty scope falls to the zero-uuid sentinel.
  return viewer.isAdmin ? q : q.or(scopeOrWithCovered(buildSaScopeOr(viewer), viewer.coveredDetachmentIds ?? []))
}

/** One status bucket as a database filter. `late` is not one: it is a Manila-day difference between two columns. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function statusHistoryQuery(q: any, status: HistoryStatus) {
  if (status === 'approved' || status === 'pending') return q.eq('review_status', status)
  if (status === 'revision') return q.in('review_status', ['for_revision', 'rejected'])
  return q
}

/** The month (PHT, on `incident_date`) and detachment filters. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function filterHistoryQuery(q: any, f: Pick<HistoryFilters, 'month' | 'det'>) {
  if (f.month) {
    const { from, to } = monthBoundsPHT(f.month) // `to` is the first day of the NEXT month
    q = q.gte('incident_date', phtDayBoundsUtc(from).gteUtc).lt('incident_date', phtDayBoundsUtc(to).gteUtc)
  }
  if (f.det) q = q.eq('detachment_id', f.det)
  return q
}

/** A UIR the chip labels "Filed late" (the phone's or the server's filing more than one Manila day after the incident). A
 *  "Synced late" row is judged on the server's receipt time alone, so it is NOT counted here. */
export function isFiledLateRow(r: { incident_date: string | null; filed_at: string | null; created_at: string | null }): boolean {
  return lateFilingMarker(r.incident_date, r.filed_at, r.created_at)?.kind === 'late'
}

/** In-memory twin of `filterHistoryQuery`, for the lean read. */
export function leanMatches(r: HistoryLeanRow, f: Pick<HistoryFilters, 'month' | 'det'>): boolean {
  if (f.det && r.detachment_id !== f.det) return false
  if (f.month && (!r.incident_date || phtDateOf(r.incident_date).slice(0, 7) !== f.month)) return false
  return true
}

/** Newest incident first, then id, the same total order the database list uses. */
export function compareHistoryNewest(a: { incident_date: string | null; id: string }, b: { incident_date: string | null; id: string }): number {
  const da = a.incident_date ? Date.parse(a.incident_date) : Number.NEGATIVE_INFINITY
  const db = b.incident_date ? Date.parse(b.incident_date) : Number.NEGATIVE_INFINITY
  if (da !== db) return da > db ? -1 : 1
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
}

/** Everything a history link carries: the calendar's section and month, then the table's filters and page. */
export type HistoryLinkState = {
  section?: string
  month?: string
  status?: HistoryStatus
  uirMonth?: string | null
  det?: string | null
  page?: number
}

/** A history link that keeps every param already in `state` and applies `patch` (`undefined` / null removes one). `page` is
 *  dropped unless the patch sets it, so a filter change starts at page 1. Defaults (status all, page 1) are left out. */
export function historyHref(state: HistoryLinkState, patch: HistoryLinkState & { page?: number }, hash = '#uirs'): string {
  const m = { ...state, page: undefined, ...patch }
  const p = new URLSearchParams()
  if (m.section) p.set('section', m.section)
  if (m.month) p.set('month', m.month)
  if (m.status && m.status !== 'all') p.set('status', m.status)
  if (m.uirMonth) p.set('uirMonth', m.uirMonth)
  if (m.det) p.set('det', m.det)
  if (m.page && m.page > 1) p.set('page', String(m.page))
  const qs = p.toString()
  return `${qs ? `?${qs}` : '?'}${hash}`
}

/** The base read of one guard's non-deleted UIRs in the viewer's scope (`opts` = the supabase-js select options). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function historyBaseQuery(supabase: any, viewer: HistoryViewer, guardId: string, select: string, opts?: { count?: 'exact'; head?: boolean }) {
  return scopeHistoryQuery(supabase.from('guard_uirs').select(select, opts).eq('guard_id', guardId).is('deleted_at', null), viewer)
}
