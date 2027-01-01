// app/dashboard/admin/deployment/expiring-files/overview/queries.ts
//
// Server-side loaders for the admin Expiring Files "Overview" tab. All
// employees-embed reads exclude EMPLOYEE_INACTIVE_STATUSES at READ time
// (same read-time-exclusion rule as lib/doc201/read.ts) — queries are kept
// slim (only the columns each pure helper needs) and parallelized.

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { getDoc201TypeMap, getDoc201EventTypeMap, getDoc201Records } from '@/lib/doc201/read'
import {
  DOC201_RENEWAL_FIELD, DOC201_RENEWAL_READ_KINDS, DOC201_RENEWAL_SOURCES, applyRenewalSourceFilter, renewalSourceOf, type Doc201RenewalSource,
} from '@/lib/doc201/renewal-events'
import type { Doc201FilterView } from '@/lib/doc201/doc-filter-views'
import { computeMovementSummary, type MovementEventSlim, type MovementSummary } from '@/lib/doc201/movement'
import { buildExpiringStrip, type ExpiringStrip, type StripSlimRecord } from '@/lib/doc201/strip'
import { shapeDueByMonth, type DueByMonthData } from '@/lib/doc201/due-by-month'
import { DOC201_MONTH_LIST_FROM, shapeExpiredHistory, type ExpiredHistoryData } from '@/lib/doc201/expired-history'
import { lescRecords, buildGuardDocRows, type Doc201Guard, type GuardDocRow } from '@/lib/doc201/portal-rows'
import { DOC201_GRID_KEYS, DOC201_LESC_KEY, type Doc201DocKey, type Doc201GridKey } from '@/lib/doc201/expiry'
import { partitionComplianceScope } from '@/lib/employees/document-compliance-scope'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  DEFAULT_RENEWED_PER_PAGE, DEFAULT_RENEWED_SORT, RENEWED_DB_COLUMN, clampRenewedPage, isDbSortKey, renewedCopyMatches, renewedCopyRank,
  renewedDocTypeIds, sortAndSlice, type RenewedCopyFilter, type RenewedSort,
} from './renewed-sort'
import { loadRenewedCopy, renewedCopyKey } from './renewed-copy'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { probeRenewalScans, type RenewalScanAvailability } from '@/lib/doc201/renewal-scan'
import { oldestOffScreenWeekStart, toOffScreenChange, type OffScreenChange } from '@/lib/doc201/license-offscreen'

const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

// "Licence renewal in review" (a security_license record with pending_renewal_id set, the marker doc201_expired_by_detachment uses) read
// in the SAME employees statement as license_expiry_date: doc201_apply_renewal moves the date and clears the marker in one transaction, so
// one statement sees both or neither. A separate lookup could pair the old date with the cleared marker and chase a renewed licence.
// The embed is filtered to the pending security_license record (the filters narrow the embedded rows, never the guards); the one FK
// between the two tables makes the embed unambiguous. hasPendingLicence re-checks the row so a dropped filter can never over-mark.
const LESC_PENDING_EMBED = 'employee_document_records(pending_renewal_id, document_types!inner(key))'
const LESC_PENDING_KEY_PATH = 'employee_document_records.document_types.key'
const LESC_PENDING_MARKER_PATH = 'employee_document_records.pending_renewal_id'
function hasPendingLicence(e: any): boolean {
  return (e.employee_document_records ?? []).some(
    (r: any) => r.pending_renewal_id != null && (Array.isArray(r.document_types) ? r.document_types[0] : r.document_types)?.key === 'security_license',
  )
}

export interface CommittedBatchLite {
  id: string
  importedAt: string
  fileDate: string | null
  stats: {
    totalExpiredActiveScope?: number | null
    renewed?: number
    newlyExpired?: number
    /** Optional columns this export did not carry — drives the per-type
     *  freshness line (lib/doc201/freshness.ts). Absent on batches committed
     *  before 2026-08-13, which reads as "carried everything". */
    absentOptionalColumns?: string[]
    /** The per-type counts the batch was staged with; its keys say which documents it could record (freshness.ts unrecordedColumns). */
    perType?: Record<string, unknown>
    /** The batch's recorded snapshot (parsed rows; created / updated from the
     *  commit plan). Optional — see lastImportCountsLine. */
    rowsRead?: number
    recordsCreated?: number
    recordsUpdated?: number
    licensesCreated?: number
    licensesUpdated?: number
  } | null
}

/** Most recent COMMITTED import batches, newest first. Default 12 — the
 *  Overview's trend sparkline plots the whole run; the Movement Summary and
 *  its PDF still ask for 2 explicitly (they compare a pair). */
export async function getCommittedBatches(limit = 12): Promise<CommittedBatchLite[]> {
  return (await getCommittedBatchesResult(limit)).batches
}

/** The same read, plus whether it FAILED: `batches` is [] on a failed read (the contract every other caller relies on), `failed` tells that
 *  apart from "no committed import yet" for the one panel (Movement summary) that must not say "fewer than two imports" about a failed read. */
export async function getCommittedBatchesResult(limit = 12): Promise<{ batches: CommittedBatchLite[]; failed: boolean }> {
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('doc201_import_batches')
    .select('id, imported_at, file_date, stats')
    .eq('status', 'committed')
    .order('imported_at', { ascending: false })
    .limit(limit)
  if (error) {
    console.error('[doc201] getCommittedBatches', { error })
    return { batches: [], failed: true }
  }
  return {
    batches: (data ?? []).map((b: any) => ({
      id: b.id,
      importedAt: b.imported_at,
      fileDate: b.file_date,
      stats: b.stats,
    })),
    failed: false,
  }
}

/** Movement summary over the two most recent committed batches; null until ≥2 exist. */
export async function loadMovementSummary(
  batches: CommittedBatchLite[],
): Promise<{ summary: MovementSummary; currLabel: string; prevLabel: string } | null> {
  if (batches.length < 2) return null
  const [curr, prev] = batches
  const supabase = await createClient()
  const events = await fetchAllRows<any>(() =>
    (supabase as any)
      .from('employee_document_events')
      .select('employee_id, kind, old_expiry, new_expiry')
      .eq('batch_id', curr.id)
      // Renewal-sourced events carry a null batch_id — exclude them so
      // import-to-import movement math isn't distorted by supervisor renewals.
      .not('batch_id', 'is', null)
      // Stable unique-key order — OFFSET paging without it can skip/duplicate
      // rows at page boundaries (repo convention, see missing/queries.ts).
      .order('id', { ascending: true }),
  )
  const slims: MovementEventSlim[] = events.map((e) => ({
    employeeId: e.employee_id,
    kind: e.kind,
    oldExpiry: e.old_expiry,
    newExpiry: e.new_expiry,
  }))
  const importDate = curr.fileDate ?? phtDateOf(curr.importedAt)
  const summary = computeMovementSummary(
    { totalExpired: prev.stats?.totalExpiredActiveScope ?? null },
    { totalExpired: curr.stats?.totalExpiredActiveScope ?? null },
    slims,
    importDate,
  )
  return {
    summary,
    currLabel: curr.fileDate ?? phtDateOf(curr.importedAt),
    prevLabel: prev.fileDate ?? phtDateOf(prev.importedAt),
  }
}

/** Slim rows for the expiring strip: doc records + LESC due within 30 days.
 *  Pass a pre-fetched `typeMap` to skip the document_types round-trip (the
 *  Overview render shares ONE getDoc201TypeMap call across its loaders);
 *  omitted → fetched here, so the loader stays usable standalone.
 *  Both row reads page via fetchAllRows — PostgREST's server-side max-rows
 *  cap (1000) silently truncates any single-request `.limit(n)` above it. */
export async function loadExpiringStrip(
  today: string,
  typeMapArg?: Map<string, Doc201DocKey>,
): Promise<ExpiringStrip> {
  const supabase = await createClient()
  const horizon = addDaysPHT(today, 30)
  const [typeMap, docRows, lescRows] = await Promise.all([
    typeMapArg ?? getDoc201TypeMap(supabase),
    fetchAllRows<any>(() =>
      (supabase as any)
        .from('employee_document_records')
        .select('expiry_date, document_type_id, employees!employee_id!inner(status)')
        .gte('expiry_date', today)
        .lte('expiry_date', horizon)
        .not('employees.status', 'in', INACTIVE_LIST)
        // Stable unique-key order for OFFSET paging (repo convention).
        .order('id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      (supabase as any)
        .from('employees')
        .select('id, license_expiry_date')
        .gte('license_expiry_date', today)
        .lte('license_expiry_date', horizon)
        .not('status', 'in', INACTIVE_LIST)
        .order('id', { ascending: true }),
    ),
  ])
  const slims: StripSlimRecord[] = []
  for (const r of docRows) {
    const key = typeMap.get(r.document_type_id) as Doc201GridKey | undefined
    if (key && r.expiry_date) slims.push({ docKey: key, expiryDate: r.expiry_date })
  }
  for (const e of lescRows) {
    if (e.license_expiry_date) slims.push({ docKey: DOC201_LESC_KEY, expiryDate: e.license_expiry_date })
  }
  return buildExpiringStrip(slims, today)
}

export interface RenewedPageRow {
  id: string
  /** The guard (employee_events.employee_id); '' only for a row whose parent could not be read. */
  employeeId: string
  guardName: string
  guardCode: string | null
  detachmentName: string | null
  /** The guard's detachment, for the "Expired documents at this site" link; null/absent when they have none. */
  detachmentId?: string | null
  /** null = the event's document type has no grid key: shown and exported as "Unknown document", never as NBI. */
  docKey: Doc201GridKey | null
  oldExpiry: string | null
  newExpiry: string | null
  renewedOn: string // YYYY-MM-DD (PHT date of created_at)
  source: Doc201RenewalSource
  /** The document's CURRENT-lane hard / soft copy projection row (plain data); absent = no information (read failed or no row) — never "missing". */
  copy?: CopyStatusRow | null
  /** Is there a scan filed FOR this renewal (not the current record's)? 'unavailable' = the lookup failed (never printed as "no scan").
   *  The file itself is opened by getRenewalScanUrl(id), which re-resolves it on the server: no storage path is in the payload. */
  scan: RenewalScanAvailability
}

/** What toRow keeps beside the row until the page's scan probe has run (stripped before the row leaves the loader). */
type RenewedWorkRow = RenewedPageRow & { createdAt: string; copyRank?: number | null; documentTypeId: string; submissionId: string | null }

/** The instant a Renewed window starts: the Manila midnight `windowDays` days before today. ONE definition shared by the list and
 *  the per-source counts RPC, so both read the same window. */
function renewedSinceIso(windowDays: number): string {
  return phtDayBoundsUtc(addDaysPHT(getRequestTodayPHT(), -windowDays)).gteUtc
}

/** Per-source EVENT counts for a Renewed window (public.doc201_renewed_source_counts); `total` = hand + import + renewal. */
export interface RenewedSourceCounts {
  total: number
  hand: number
  import: number
  renewal: number
}

/** The Renewed chips' breakdown: one invoker RPC (total and the three parts from the SAME statement, so they always add
 *  up; filters, window and source mapping match the list, see migration 20261108140300). It counts across ALL sources: the
 *  source chip narrows the list, not this breakdown. The list's own pagination `count: exact` is a separate statement and can
 *  differ transiently while an import commits; the section shows this total next to the parts, never mixes the two.
 *  Returns null on any failure (error, thrown fetch, malformed row) so the caller keeps today's chips without a breakdown. */
export async function loadRenewedSourceCounts(
  windowDays: 7 | 14 | 30,
  opts?: { docView?: Doc201FilterView; typeMapArg?: Map<string, Doc201GridKey> },
): Promise<RenewedSourceCounts | null> {
  if (opts?.docView && opts.docView !== 'all') return loadRenewedSourceCountsForDocs(windowDays, opts.docView, opts.typeMapArg)
  try {
    const supabase = await createClient()
    const { data, error } = await (supabase as any).rpc('doc201_renewed_source_counts', { p_since: renewedSinceIso(windowDays) })
    if (error) {
      console.error('[doc201] loadRenewedSourceCounts', { error })
      return null
    }
    const r = Array.isArray(data) ? data[0] : data
    const counts = r && {
      total: Number(r.total), hand: Number(r.by_hand), import: Number(r.by_import), renewal: Number(r.by_renewal),
    }
    if (!counts || !Object.values(counts).every((n) => Number.isFinite(n))) return null
    return counts
  } catch (e) {
    console.error('[doc201] loadRenewedSourceCounts', { error: e })
    return null
  }
}

/** The per-source counts for a document chip. The RPC takes no document filter, so with a chip on the three counts are exact head-count
 *  reads with the RPC's own predicates (kind renewed|manual_edit, doc201_is_renewal, created_at >= since, employee not in the inactive
 *  statuses) plus the chip's document_type_ids; the source split is the same kind / submission_id mapping (applyRenewalSourceFilter), which
 *  partitions the events, so total = hand + import + renewal. null on any failure, like the RPC path. */
async function loadRenewedSourceCountsForDocs(
  windowDays: 7 | 14 | 30,
  docView: Doc201FilterView,
  typeMapArg?: Map<string, Doc201GridKey>,
): Promise<RenewedSourceCounts | null> {
  try {
    const supabase = await createClient()
    const typeMap = typeMapArg ?? (await getDoc201EventTypeMap(supabase))
    const ids = renewedDocTypeIds(docView, typeMap)
    if (ids && ids.length === 0) return { total: 0, hand: 0, import: 0, renewal: 0 }
    const sinceIso = renewedSinceIso(windowDays)
    const countFor = async (source: Doc201RenewalSource): Promise<number> => {
      let q = (supabase as any)
        .from('employee_document_events')
        .select('id, employees!employee_id!inner(status)', { count: 'exact', head: true })
        .in('kind', DOC201_RENEWAL_READ_KINDS)
        .eq(DOC201_RENEWAL_FIELD, true)
        .gte('created_at', sinceIso)
      if (ids) q = q.in('document_type_id', ids)
      const { count, error } = await applyRenewalSourceFilter(q.not('employees.status', 'in', INACTIVE_LIST), source)
      if (error || typeof count !== 'number') throw new Error('renewed source count read failed')
      return count
    }
    const [hand, imported, renewal] = await Promise.all(DOC201_RENEWAL_SOURCES.map(countFor))
    return { total: hand + imported + renewal, hand, import: imported, renewal }
  } catch (e) {
    console.error('[doc201] loadRenewedSourceCounts', { error: e })
    return null
  }
}

/** Server-paginated renewals (`renewed` events plus hand renewals: a manual
 *  edit that moved an expired document into the future, via the
 *  `doc201_is_renewal` computed field) within the last `windowDays`, newest
 *  first unless `sort` says otherwise. Pass a pre-fetched EVENT type map (`getDoc201EventTypeMap`: the eight types plus Security License) to skip
 *  the document_types round-trip (same single-fetch-per-render rule as the loaders above).
 *
 *  Sorting is exact across pages. renewed / old_expiry / new_expiry are columns of the events
 *  table, so PostgREST orders them (nulls last, `id` tiebreak) and `.range()` slices the page.
 *  guard / detachment / document live on an embedded parent row, which PostgREST cannot order
 *  by (see records-query.ts), so the whole window (≤ 30 days) is read, sorted in TS and sliced.
 *  A page past the end is clamped to the last page; the page actually served is returned.
 *  A failed read of the events returns `failed: true` (the list is unknown, not empty). */
export async function loadRenewedPage(opts: {
  windowDays: 7 | 14 | 30
  page: number
  perPage?: number
  typeMapArg?: Map<string, Doc201GridKey>
  /** Narrow to one source (hand / import / renewal); absent = all. Server-side so total and pages stay exact. */
  source?: Doc201RenewalSource | null
  /** Already-validated sort (parseRenewedSort); absent = renewed, newest first. */
  sort?: RenewedSort
  /** Copy chip (parseRenewedCopy): narrow to hard missing / soft missing / promise overdue. Server-side so total and pages stay exact. */
  copy?: RenewedCopyFilter | null
  /** Document chip (parseRenewedDocView): narrow to the events of that chip's document types; absent / 'all' = every document. Server-side so total and pages stay exact. */
  docView?: Doc201FilterView
}): Promise<{ rows: RenewedPageRow[]; total: number; page: number; copyUnavailable?: boolean; failed?: boolean }> {
  const supabase = await createClient()
  const perPage = opts.perPage ?? DEFAULT_RENEWED_PER_PAGE
  const sort = opts.sort ?? DEFAULT_RENEWED_SORT
  const requestedPage = Number.isInteger(opts.page) && opts.page >= 1 ? opts.page : 1
  const typeMap = opts.typeMapArg ?? (await getDoc201EventTypeMap(supabase))
  const sinceIso = renewedSinceIso(opts.windowDays)
  const docTypeIds = renewedDocTypeIds(opts.docView ?? 'all', typeMap)
  // A chip whose documents have no type row selects nothing: an empty list, never an unfiltered one.
  if (docTypeIds && docTypeIds.length === 0) return { rows: [], total: 0, page: 1 }
  const buildFiltered = (select: string, selectOpts?: { count: 'exact' }) => {
    const base = (supabase as any)
      .from('employee_document_events')
      .select(select, selectOpts)
      .in('kind', DOC201_RENEWAL_READ_KINDS)
      .eq(DOC201_RENEWAL_FIELD, true)
      .gte('created_at', sinceIso)
    return applyRenewalSourceFilter((docTypeIds ? base.in('document_type_id', docTypeIds) : base)
      .not('employees.status', 'in', INACTIVE_LIST), opts.source)
  }
  const SELECT =
    'id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at, submission_id, employees!employee_id!inner(full_name, guard_code, status, detachment_id, detachments!detachment_id(name))'

  const toRow = (e: any): RenewedWorkRow => {
    // An unmapped type keeps its row (so rendered rows stay in sync with the exact `count`) with a null docKey, shown as
    // "Unknown document"; warn so a producer change is noticed.
    const mapped = typeMap.get(e.document_type_id)
    if (!mapped) console.warn('[doc201] unmapped document_type_id', { documentTypeId: e.document_type_id })
    return {
      id: e.id,
      employeeId: (e.employee_id ?? '') as string,
      guardName: e.employees?.full_name ?? '(unknown)',
      guardCode: e.employees?.guard_code ?? null,
      detachmentName: e.employees?.detachments?.name ?? null,
      detachmentId: (e.employees?.detachment_id ?? null) as string | null,
      docKey: mapped ?? null,
      oldExpiry: e.old_expiry,
      newExpiry: e.new_expiry,
      renewedOn: phtDateOf(e.created_at),
      source: renewalSourceOf(e),
      scan: 'unavailable', // placeholder until withScans() probes the served page
      createdAt: e.created_at,
      documentTypeId: (e.document_type_id ?? '') as string,
      submissionId: (e.submission_id ?? null) as string | null,
    }
  }
  const strip = ({ createdAt: _c, copyRank: _r, documentTypeId: _t, submissionId: _s, ...row }: RenewedWorkRow): RenewedPageRow => row
  // ONE probe per served page (<= 100 events, chunked inside): the caller's own client, whose RLS admits the admin tier this section is
  // gated to (employee_document_records, employee_document_records_audit, doc201_scan_history, doc201_renewal_submissions are all readable by it).
  const withScans = async (items: RenewedWorkRow[]): Promise<RenewedWorkRow[]> => {
    // An unmapped type has no scan lookup (the View action refuses it), so it is not probed and never offers View: scan 'none'.
    const mapped = items.filter((i) => i.docKey !== null)
    const availability = await probeRenewalScans(supabase, mapped.map((i) => ({
      id: i.id, employeeId: i.employeeId, documentTypeId: i.documentTypeId, docKey: i.docKey as string, newExpiry: i.newExpiry, submissionId: i.submissionId,
    })))
    return items.map((i) => ({ ...i, scan: i.docKey === null ? 'none' : availability.get(i.id) ?? 'unavailable' }))
  }
  const today = getRequestTodayPHT()
  const withCopy = (rows: RenewedPageRow[], map: Map<string, CopyStatusRow> | null): RenewedPageRow[] =>
    map ? rows.map((r) => ({ ...r, copy: map.get(renewedCopyKey(r.employeeId, r.docKey)) ?? null })) : rows

  if (!isDbSortKey(sort.key) || opts.copy) {
    // Embedded-column sort: read the whole window (fetchAllRows pages past the 1000-row cap and
    // appends the unique `id` tiebreak), sort here, slice. total is the exact row count.
    let raw: any[]
    try {
      raw = await fetchAllRows<any>(() => buildFiltered(SELECT).order('created_at', { ascending: false }))
    } catch (error) {
      console.error('[doc201] loadRenewedPage', { error })
      return { rows: [], total: 0, page: requestedPage, failed: true }
    }
    let items: RenewedWorkRow[] = raw.map(toRow)
    // The copy sort and the copy chips need every row's state before slicing; otherwise only the served page is read.
    const needAll = sort.key === 'copy' || !!opts.copy
    let copyMap: Map<string, CopyStatusRow> | null | undefined
    if (needAll) {
      copyMap = await loadRenewedCopy(supabase, items, today)
      if (copyMap) {
        const map = copyMap
        items = items.map((i) => {
          const c = map.get(renewedCopyKey(i.employeeId, i.docKey))
          return { ...i, copyRank: c ? renewedCopyRank(c) : null }
        })
        // A pair with no current-lane projection row is not "hard missing" (nothing is known), so a chip excludes it.
        if (opts.copy) {
          const chip = opts.copy
          items = items.filter((i) => { const c = map.get(renewedCopyKey(i.employeeId, i.docKey)); return !!c && renewedCopyMatches(c, chip) })
        }
      }
    }
    const sliced = sortAndSlice(items, sort, requestedPage, perPage)
    const { total, page } = sliced
    const rows = await withScans(sliced.rows)
    if (copyMap === undefined) copyMap = await loadRenewedCopy(supabase, rows, today)
    return { rows: withCopy(rows.map(strip), copyMap), total, page, ...(copyMap === null ? { copyUnavailable: true } : {}) }
  }

  const column = RENEWED_DB_COLUMN[sort.key as keyof typeof RENEWED_DB_COLUMN]
  const fetchPage = (p: number) => {
    const from = (p - 1) * perPage
    return buildFiltered(SELECT, { count: 'exact' })
      // Stable unique-key tiebreaker — a bulk import stamps up to 500 renewed
      // events with the SAME created_at, so .range() page boundaries over a
      // created_at-only order can skip/duplicate rows (repo convention).
      .order(column, { ascending: sort.dir === 'asc', nullsFirst: false })
      .order('id', { ascending: true })
      .range(from, from + perPage - 1)
  }
  let { data, count, error } = await fetchPage(requestedPage)
  // PostgREST answers an offset beyond the exact count with 416 / PGRST103 (no rows, no count),
  // not an empty page. Page 1 is always satisfiable, so read it for the exact total and let the
  // clamp below serve the last page.
  let pastEnd = false
  if ((error as { code?: string } | null)?.code === 'PGRST103') {
    pastEnd = true
    ;({ data, count, error } = await fetchPage(1))
  }
  if (error) {
    console.error('[doc201] loadRenewedPage', { error })
    return { rows: [], total: 0, page: requestedPage, failed: true }
  }
  let page = pastEnd ? 1 : requestedPage
  const total: number = count ?? 0
  const clamped = clampRenewedPage(requestedPage, total, perPage)
  if (clamped !== page) {
    // Deep link past the end (e.g. a bigger page size): serve the last page instead of an empty one.
    page = clamped
    ;({ data, error } = await fetchPage(clamped))
    if (error) {
      console.error('[doc201] loadRenewedPage', { error })
      return { rows: [], total: 0, page: requestedPage, failed: true }
    }
  }
  const pageRows = (await withScans((data ?? []).map(toRow))).map(strip)
  const copyMap = await loadRenewedCopy(supabase, pageRows, today)
  return { total, page, rows: withCopy(pageRows, copyMap), ...(copyMap === null ? { copyUnavailable: true } : {}) }
}

/** Inverted type map (docKey → document_type_id) — the strip chips need
 *  `?type=<typeId>` deep links into the All records tab. Accepts an optional
 *  pre-fetched typeMap (same single-fetch-per-render rule as above). */
export async function getTypeIdByKey(
  typeMapArg?: Map<string, Doc201DocKey>,
): Promise<Partial<Record<Doc201GridKey, string>>> {
  const typeMap = typeMapArg ?? (await getDoc201TypeMap(await createClient())) // Map<typeId, key>
  const out: Partial<Record<Doc201GridKey, string>> = {}
  for (const [id, key] of typeMap) out[key] = id
  return out
}

export interface RankedDetachmentRow {
  detachmentId: string | null
  detachmentName: string
  expiredDocs: number
  guardsAffected: number
  worstDaysOverdue: number
  perType: Partial<Record<Doc201GridKey, number>>
  /** Longest days overdue per document key. Absent when the RPC predates the selection columns (migration 20261109150200). */
  perTypeWorst?: Partial<Record<Doc201GridKey, number>>
  /** Guards per EXACT set of expired documents: { 'drug_test,lesc': 2 } (sorted, comma-joined keys). Absent like `perTypeWorst`. */
  guardSets?: Record<string, number>
  /** Guards per EXACT set of documents due within 30 days (same key format as `guardSets`). Absent when the RPC predates migration 20270223090000. */
  expiringGuardSets?: Record<string, number>
}

/** League table of detachments by expired-doc count — Task 1's
 *  `doc201_expired_by_detachment(p_today)` RPC, already scoped to active
 *  guards server-side and ordered expired_docs desc. */
export type RankedByDetachment = { ok: true; rows: RankedDetachmentRow[] } | { ok: false }

/** `{ ok: false }` is a failed read, NOT an empty league table: callers must say "unavailable" and never "every active guard is current". */
export async function loadRankedByDetachment(today: string): Promise<RankedByDetachment> {
  const supabase = await createClient()
  // One response is capped at 1,000 rows and the expiring-only detachments sort last, so read every page. OFFSET paging over the RPC's
  // ranking would skip a row whenever a renewal changes the ranking between two requests, so page by KEYSET on `detachment_id`: unique and
  // independent of the ranking. A row that changes rank is still read once; one that stops qualifying is simply absent. The NULL
  // "Unassigned" row (at most one) has its own request. The RPC's display order is rebuilt below.
  const PAGE = 1000
  const read = async (build: (q: any) => any): Promise<any[] | null> => {
    try {
      const { data: page, error, status } = await build((supabase as any).rpc('doc201_expired_by_detachment', { p_today: today }))
      // An error-less status 0 reply never reached the server: unavailable, not an empty page (same rule as fetchAllRows).
      if (error || status === 0) { console.error('[doc201] loadRankedByDetachment', { error }); return null }
      return (page ?? []) as any[]
    } catch (e) {
      // A rejected request (network drop) is unavailable too, never an escaped throw.
      console.error('[doc201] loadRankedByDetachment', { error: e })
      return null
    }
  }
  const data: any[] = []
  const unassigned = await read((q) => q.is('detachment_id', null))
  if (unassigned === null) return { ok: false }
  data.push(...unassigned)
  let lastId: string | null = null
  for (;;) {
    const page = await read((q) => {
      let r = q.not('detachment_id', 'is', null).order('detachment_id', { ascending: true }).limit(PAGE)
      if (lastId !== null) r = r.gt('detachment_id', lastId)
      return r
    })
    if (page === null) return { ok: false }
    data.push(...page)
    if (page.length < PAGE) break
    lastId = page[page.length - 1].detachment_id
  }
  // The RPC's display order: expired_docs desc, guards_affected desc, detachment_name asc, then detachment_id (NULL last).
  data.sort((x, y) =>
    Number(y.expired_docs) - Number(x.expired_docs)
    || Number(y.guards_affected) - Number(x.guards_affected)
    || String(x.detachment_name).localeCompare(String(y.detachment_name))
    || (x.detachment_id === y.detachment_id ? 0 : x.detachment_id === null ? 1 : y.detachment_id === null ? -1 : x.detachment_id < y.detachment_id ? -1 : 1))
  return { ok: true, rows: data.map((r: any) => ({
    detachmentId: r.detachment_id,
    detachmentName: r.detachment_name,
    expiredDocs: Number(r.expired_docs),
    guardsAffected: Number(r.guards_affected),
    worstDaysOverdue: Number(r.worst_days_overdue),
    perType: r.per_type ?? {},
    // Undefined (not {}) for an old RPC without the columns: an empty object would claim "no expired documents".
    perTypeWorst: r.per_type_worst ?? undefined,
    guardSets: r.guard_sets ?? undefined,
    expiringGuardSets: r.expiring_guard_sets ?? undefined,
  })) }
}

/** What both chase loaders return: every in-scope guard once (`rows`) plus the
 *  three bucketed views over the same rows. */
export type DetachmentDocRows = ReturnType<typeof buildGuardDocRows> & {
  /** Set ONLY when the employees read or the document-records read (any chunk of it) failed: the empty buckets then mean "could not load",
   *  not "nobody to chase". */
  unavailable?: true
}

const EMPTY_DOC_ROWS: DetachmentDocRows = { rows: [], expired: [], expiring: [], missing: [] }
const UNAVAILABLE_DOC_ROWS: DetachmentDocRows = { ...EMPTY_DOC_ROWS, unavailable: true }

/** Guards + doc rows for one detachment (Task 9's inline drill-down + Task
 *  10's dedicated detachment page). Pass a pre-fetched `typeMap` to skip the
 *  document_types round-trip (same single-fetch-per-render rule as the
 *  loaders above). The employees read is capped at `.limit(1000)` WITHOUT
 *  fetchAllRows paging — that's deliberate, not an oversight: a single
 *  detachment never approaches PostgREST's 1000-row server cap (the largest
 *  detachment today has ~350 active guards), so this read is bounded by
 *  design, unlike the tab-wide reads above which genuinely need paging. */
export async function loadDetachmentDocRows(
  detachmentId: string,
  today: string,
  typeMapArg?: Map<string, Doc201DocKey>,
  /** Optional doc-type filter (?types= on the PDF routes). Applied BEFORE
   *  buildGuardDocRows so buckets, counts and sort reflect the selection. */
  docKeys?: readonly Doc201GridKey[],
): Promise<DetachmentDocRows> {
  const supabase = await createClient()
  const { data: emps, error, status } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, position, employee_type, status, detachment_id, license_expiry_date, detachments!detachment_id(name), ' + LESC_PENDING_EMBED)
    .eq('detachment_id', detachmentId)
    .not('status', 'in', INACTIVE_LIST)
    .eq(LESC_PENDING_KEY_PATH, 'security_license')
    .not(LESC_PENDING_MARKER_PATH, 'is', null)
    .limit(1000)
  // An error-less status 0 reply never reached the server (same rule as selectInChunksStrict / fetchAllRows): unavailable, not "nobody here".
  if (error || status === 0) {
    console.error('[doc201] loadDetachmentDocRows', { error })
    return UNAVAILABLE_DOC_ROWS
  }
  // Same compliance denominator the Missing tab uses: seeded TEST* fixtures
  // and office/training-only staff carry no 201 records at all, so now that a
  // zero-record guard produces a row they would each print as missing EVERY
  // required document (19 fixtures + 2 office staff org-wide). They were
  // invisible before only because the old early-out dropped them.
  const { inScope } = partitionComplianceScope((emps ?? []) as any[])
  if (!inScope.length) return EMPTY_DOC_ROWS
  const guards: Doc201Guard[] = inScope.map((e: any) => ({
    id: e.id,
    fullName: e.full_name,
    guardCode: e.guard_code,
    position: e.position,
    employeeType: e.employee_type ?? null,
    detachmentId: e.detachment_id,
    detachmentName: e.detachments?.name ?? null,
  }))
  const typeMap = typeMapArg ?? (await getDoc201TypeMap(supabase))
  // Strict: a records read that errors (or loses one chunk of a large site) must not read as "nothing on file" / "no expired documents".
  let allRecords: Awaited<ReturnType<typeof getDoc201Records>>
  try {
    allRecords = await getDoc201Records(supabase, guards.map((g) => g.id), typeMap, { strict: true })
  } catch (error) {
    console.error('[doc201] loadDetachmentDocRows records', { error })
    return UNAVAILABLE_DOC_ROWS
  }
  // getDoc201Records is shared with surfaces that DO want pendingRenewalId
  // surfaced (e.g. the profile panel's "Renewal pending" badge, Task 11) — so
  // the exclusion happens here, at this call site, rather than in the shared
  // helper. A pending doc is already being handled through the Renewals tab;
  // it should not also show up on the per-detachment chase grid / PDF.
  //
  // The pending KEYS still travel (as `${guardId}:${docKey}`) so the missing
  // bucket knows the document is on file — dropping the record without
  // dropping the knowledge would turn every doc awaiting review into a
  // "nothing on file" chase instruction on a printed sheet.
  const records = allRecords.filter((r) => r.pendingRenewalId == null)
  const pending = new Set(
    allRecords.filter((r) => r.pendingRenewalId != null).map((r) => `${r.employeeId}:${r.docKey}`),
  )
  // The licence date lives on employees, so its pending marker is the guard's security_license record (same condition as the Overview
  // RPC). Only a guard WITH a licence date: a pending stub against a never-filed licence stays missing, like every other document.
  // The marker came back in the SAME employees read as the date (one snapshot): a renewal approved a moment later cannot leave an
  // expired date without its marker.
  if (!docKeys || docKeys.includes(DOC201_LESC_KEY)) {
    for (const e of inScope) if (e.license_expiry_date && hasPendingLicence(e)) pending.add(`${e.id}:${DOC201_LESC_KEY}`)
  }
  const withLesc = [
    ...records,
    ...lescRecords(inScope.map((e: any) => ({ id: e.id, licenseExpiryDate: e.license_expiry_date }))),
  ]
  const chase = docKeys ? withLesc.filter((r) => docKeys.includes(r.docKey)) : withLesc
  return buildGuardDocRows(guards, chase, today, pending, { requiredKeys: docKeys ?? DOC201_GRID_KEYS })
}

export interface DetachmentChaseGroup {
  detachmentId: string | null
  detachmentName: string
  /** Every in-scope guard at this detachment, one row each — the input the
   *  route-split sections read. */
  rows: GuardDocRow[]
  expired: GuardDocRow[]
  expiring: GuardDocRow[]
  missing: GuardDocRow[]
}

/** Every detachment's chase rows in ONE data pass (bulk chase-pack PDF) —
 *  three whole-table fetches instead of 234 per-detachment round-trips.
 *
 *  ⚠️ ROSTER-FIRST since PR 3. This used to start from
 *  `employee_document_records` inner-joined to `employees`, which made a guard
 *  with zero records structurally unable to enter the pack — no render-side fix
 *  could reach them, and 21 guards holding nothing at all printed as nothing,
 *  i.e. indistinguishable from compliant. It now pages the active workforce
 *  (~2k rows) and LEFT-joins the records in JS, which is the only shape that
 *  can carry a zero-record guard.
 *
 *  Groups by the guard's detachment, keeps only groups with something to chase,
 *  orders by expired-docs desc (matches the ranked table), name asc; guards
 *  with no detachment collapse into a trailing "Unassigned" group — the largest
 *  single missing cluster in the org (119 slots / 18 guards, measured
 *  2026-08-25) and one no per-site sheet could previously carry.
 *
 *  A failed read REJECTS (fetchAllRows throws on any failed page, including a later one, and on a request that never reached the server;
 *  the type map read throws too), never an empty or partial result. The two print-pack routes catch the rejection and answer status 500
 *  with no file (the Excel route a fixed plain-text body, the PDF route a small HTML error page; lib/pdf/error-response.ts). */
export async function loadAllDetachmentDocRows(
  today: string,
  /** Optional doc-type filter (?types= on the bulk pack). Doc-record types are
   *  filtered in SQL (whole-table read); the LESC arm is skipped entirely when
   *  'lesc' is excluded. */
  docKeys?: readonly Doc201GridKey[],
  /** Optional detachment include-list (`?det=` on the bulk pack / Excel). Applied in memory to the groups, never as a `.in()` of ids:
   *  the reads above are whole-table by design, so a hundreds-long list is just a Set lookup here. Guards with no detachment
   *  (the "Unassigned" group) are never in a list of ids. */
  detachmentIds?: readonly string[],
): Promise<DetachmentChaseGroup[]> {
  const supabase = await createClient()
  const typeMap = await getDoc201TypeMap(supabase)

  const wantLesc = !docKeys || docKeys.includes(DOC201_LESC_KEY)
  // Invert the type map to push the filter into SQL. ['lesc']-only → empty
  // id list → .in(...,[]) matches nothing, which is correct.
  const typeIdFilter = docKeys
    ? [...typeMap].filter(([, key]) => docKeys.includes(key)).map(([id]) => id)
    : null

  const [empRows, recRows] = await Promise.all([
    // The roster. `id` is the fetchAllRows tiebreak (unique) — `detachment_id`
    // or `full_name` would tie across pages and silently drop guards.
    fetchAllRows<any>(() =>
      (supabase as any)
        .from('employees')
        .select('id, full_name, guard_code, position, employee_type, detachment_id, license_expiry_date, status, detachments!detachment_id(name), ' + LESC_PENDING_EMBED)
        .not('status', 'in', INACTIVE_LIST)
        .eq(LESC_PENDING_KEY_PATH, 'security_license')
        .not(LESC_PENDING_MARKER_PATH, 'is', null)
        .order('id', { ascending: true }),
    ),
    // Records for the WHOLE table, no employees embed: the roster above is the
    // scope now, so an inner join would only re-filter what we already hold and
    // cost a join per page. `pending_renewal_id` rides along instead of being
    // filtered in SQL — the missing bucket needs to know a doc awaiting review
    // is on file (see loadDetachmentDocRows).
    fetchAllRows<any>(() => {
      let q = (supabase as any)
        .from('employee_document_records')
        .select('employee_id, document_type_id, expiry_date, pending_renewal_id')
        .not('expiry_date', 'is', null)
      if (typeIdFilter) q = q.in('document_type_id', typeIdFilter)
      return q.order('id', { ascending: true })
    }),
  ])

  // Same compliance denominator as the Missing tab — see loadDetachmentDocRows.
  const { inScope } = partitionComplianceScope(empRows)

  const guardsById = new Map<string, Doc201Guard>()
  const recordsByGuard = new Map<string, { employeeId: string; docKey: Doc201GridKey; expiryDate: string }[]>()
  const pending = new Set<string>()
  for (const e of inScope) {
    guardsById.set(e.id, {
      id: e.id,
      fullName: e.full_name,
      guardCode: e.guard_code,
      position: e.position,
      employeeType: e.employee_type ?? null,
      detachmentId: e.detachment_id ?? '',
      detachmentName: e.detachments?.name ?? null,
    })
    if (wantLesc && e.license_expiry_date) {
      recordsByGuard.set(e.id, [{ employeeId: e.id, docKey: DOC201_LESC_KEY, expiryDate: e.license_expiry_date }])
    }
  }

  // Licence under a pending renewal: the RPC drops that LESC, so the sheet marks it pending (muted, not counted) instead of chasing it.
  // Only a guard WITH a licence date (a pending stub against a never-filled licence stays missing, like every other document). The marker
  // rides in the roster read above, in the same snapshot as the date.
  if (wantLesc) {
    for (const e of inScope) if (e.license_expiry_date && hasPendingLicence(e)) pending.add(`${e.id}:${DOC201_LESC_KEY}`)
  }

  for (const r of recRows) {
    if (!guardsById.has(r.employee_id)) continue // out of scope (terminal / fixture / office staff)
    const key = typeMap.get(r.document_type_id)
    if (!key) continue
    if (r.pending_renewal_id != null) {
      // On file, awaiting review: neither chased nor counted missing.
      pending.add(`${r.employee_id}:${key}`)
      continue
    }
    const list = recordsByGuard.get(r.employee_id) ?? []
    list.push({ employeeId: r.employee_id, docKey: key, expiryDate: r.expiry_date })
    recordsByGuard.set(r.employee_id, list)
  }

  // Group guards by detachment, build rows per group with the shared builder.
  const groups = new Map<string, { detachmentId: string | null; detachmentName: string; guards: Doc201Guard[] }>()
  for (const g of guardsById.values()) {
    const key = g.detachmentId || 'unassigned'
    let grp = groups.get(key)
    if (!grp) {
      grp = {
        detachmentId: g.detachmentId || null,
        detachmentName: g.detachmentId ? (g.detachmentName ?? 'Unknown') : 'Unassigned',
        guards: [],
      }
      groups.set(key, grp)
    }
    grp.guards.push(g)
  }

  const requiredKeys = docKeys ?? DOC201_GRID_KEYS
  const onlyIds = detachmentIds ? new Set(detachmentIds.map((i) => i.toLowerCase())) : null
  const out: DetachmentChaseGroup[] = []
  for (const grp of groups.values()) {
    if (onlyIds && !(grp.detachmentId && onlyIds.has(grp.detachmentId.toLowerCase()))) continue
    const records = grp.guards.flatMap((g) => recordsByGuard.get(g.id) ?? [])
    const { rows, expired, expiring, missing } = buildGuardDocRows(
      grp.guards, records, today, pending, { requiredKeys },
    )
    // A detachment with nothing expired, nothing due and nothing unfiled earns
    // no page — the pack stays a chase list, not a roster dump.
    if (expired.length === 0 && expiring.length === 0 && missing.length === 0) continue
    out.push({
      detachmentId: grp.detachmentId,
      detachmentName: grp.detachmentName,
      rows, expired, expiring, missing,
    })
  }
  const expiredDocs = (g: DetachmentChaseGroup) => g.expired.reduce((n, r) => n + r.expiredCount, 0)
  const missingDocs = (g: DetachmentChaseGroup) => g.missing.reduce((n, r) => n + r.missingCount, 0)
  out.sort((a, b) => {
    // Unassigned always trails (can't be walked store-to-store).
    if ((a.detachmentId == null) !== (b.detachmentId == null)) return a.detachmentId == null ? 1 : -1
    return (expiredDocs(b) + missingDocs(b)) - (expiredDocs(a) + missingDocs(a)) ||
      a.detachmentName.localeCompare(b.detachmentName)
  })
  return out
}

/** First month of the backlog history table. Fixed, not rolling — Jan 2026 is
 *  where the owner's series starts; every earlier renewal is invisible to the
 *  reconstruction anyway (the event ledger begins 2026-07-20). */
const DOC201_HISTORY_START = '2026-01-01'

/** Monthly expired-backlog history (Overview table) — doc201_expired_history
 *  RPC. Closed months come from month-end snapshots that never change again;
 *  the RPC rebuilds each month from current expiry + renewal events
 *  (validity-inferred issue dates), counting the guards who were active AT
 *  that month-end (employment episodes, rehires included) and keeping documents
 *  awaiting renewal verification. The current month reads as of today and
 *  leaves out pending-renewal uploads, mirroring the live Expired card
 *  (doc201_expired_by_detachment). Null on RPC failure → the section degrades
 *  to a quiet note.
 *
 *  Which months are frozen is read from public.doc201_expired_history_months
 *  alongside the RPC. That read is decoration only (it draws the lock icons),
 *  so an error there logs and falls back to "none frozen" — it never blanks
 *  the table.
 *
 *  `detachmentId` scopes the whole series to one site (the detachment 201 page
 *  and Overview under `?detachment=`). The RPC parameter is named
 *  `p_detachment_id` and defaults to NULL — PostgREST resolves RPC overloads by
 *  ARGUMENT NAME, so this spelling is load-bearing; omitting the key entirely
 *  (what `?? undefined` does) is the company-wide call. Shipped live in #935. */
export async function loadExpiredHistory(
  today: string,
  detachmentId?: string | null,
): Promise<ExpiredHistoryData | null> {
  const supabase = await createClient()
  const [{ data, error }, frozenRes] = await Promise.all([
    (supabase as any).rpc('doc201_expired_history', {
      p_start: DOC201_HISTORY_START,
      p_today: today,
      p_detachment_id: detachmentId ?? null,
    }),
    (supabase as any)
      .from('doc201_expired_history_months')
      .select('month, frozen_at, detail_status')
      .gte('month', DOC201_HISTORY_START),
  ])
  if (error) {
    console.error('[doc201] loadExpiredHistory', { error })
    return null
  }
  const frozen: Record<string, string> = {}
  const detail: Record<string, 'complete' | 'unavailable'> = {}
  if (frozenRes.error) {
    console.error('[doc201] loadExpiredHistory frozen months', { error: frozenRes.error })
  } else {
    for (const r of (frozenRes.data ?? []) as { month: string; frozen_at: string; detail_status: string | null }[]) {
      if (!r.month || !r.frozen_at) continue
      const key = String(r.month).slice(0, 7)
      frozen[key] = r.frozen_at
      if (r.detail_status === 'complete' || r.detail_status === 'unavailable') detail[key] = r.detail_status
      // A month from 2026-11 on frozen by the previous freeze body (late migration, or after the rollback runbook) has no status and no list: repairable like 'unavailable'.
      else if (r.detail_status == null && key >= DOC201_MONTH_LIST_FROM) detail[key] = 'unavailable'
    }
  }
  return shapeExpiredHistory(
    (data ?? []).map((r: any) => ({
      month: r.month,
      doc_key: r.doc_key,
      expired_count: Number(r.expired_count),
    })),
    DOC201_HISTORY_START,
    today,
    frozen,
    detail,
  )
}

/** Due-by-month calendar data (Overview panel) — doc201_due_by_month RPC
 *  (renewal-aware on both arms, active scope in SQL) shaped into a
 *  zero-filled 12-month timeline. Null on RPC failure → the panel degrades
 *  to a quiet note (same idiom as the other Overview loaders). */
export async function loadDueByMonth(today: string, months = 12): Promise<DueByMonthData | null> {
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('doc201_due_by_month', {
    p_from: today,
    p_months: months,
  })
  if (error) {
    console.error('[doc201] loadDueByMonth', { error })
    return null
  }
  return shapeDueByMonth(
    (data ?? []).map((r: any) => ({ month: r.month, doc_key: r.doc_key, due_count: Number(r.due_count) })),
    today,
    months,
  )
}

/** The card's data: the 'other' changes of the last `OFFSCREEN_WEEKS` PHT weeks plus the log's tracking start (earliest
 *  recorded_at, the first moment it could see a write). `ok: false` = a read failed: the card says "Unavailable", never 0. */
export type OffScreenCardData =
  | { ok: true; rows: OffScreenChange[]; trackingStart: string | null }
  | { ok: false }

/**
 * doc201_license_changes where writer = 'other' and changed_at >= the start of the oldest week (Monday 00:00 PHT), with the guard
 * embedded (h26). Cookie client: RLS limits the log to admin-tier / supervisor / the guard themself; the card is gated to the
 * admin tier by its slot. Own `id desc` order with `tiebreak: null` (fetchAllRows would append an ascending id; R-17).
 * Every `.error` is checked and a failure logs a constant message (h14).
 */
export async function loadOffScreenLicenseChanges(today: string): Promise<OffScreenCardData> {
  try {
    const supabase = await createClient()
    const sinceUtc = phtDayBoundsUtc(oldestOffScreenWeekStart(today)).gteUtc
    const [raw, first] = await Promise.all([
      fetchAllRows<Record<string, unknown>>(
        () => (supabase as any)
          .from('doc201_license_changes')
          .select('id, employee_id, old_expiry, new_expiry, changed_at, employees!employee_id(full_name, guard_code)')
          .eq('writer', 'other')
          .gte('changed_at', sinceUtc)
          .order('id', { ascending: false }),
        1000,
        { tiebreak: null },
      ),
      (supabase as any)
        .from('doc201_license_changes')
        .select('recorded_at')
        .order('recorded_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(1),
    ])
    if (first.error) throw first.error
    return {
      ok: true,
      rows: raw.map(toOffScreenChange),
      trackingStart: ((first.data as { recorded_at: string }[] | null)?.[0]?.recorded_at) ?? null,
    }
  } catch (error) {
    console.error('[doc201] loadOffScreenLicenseChanges', { error })
    return { ok: false }
  }
}
