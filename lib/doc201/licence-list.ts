// lib/doc201/licence-list.ts
//
// The 201 Files "Licences" list: URL params -> the doc201_licence_due_rows RPC -> rows. The RPC is SERVICE ROLE ONLY (20261130100000): pass
// the ADMIN client, and authorize first -- `{ all: true }` only after the admin 201 Files gate, otherwise the supervisor's roster scope.
// An empty scope returns nothing without calling the database (never "all"); a detachment filter is intersected with the scope, never
// widens it. A failed read THROWS (fail closed: a list that silently drops rows is worse than an error). No 1,000-row cap: the exports
// read every page (loadAllLicenceRows).
//
// `window=nodate` is the OTHER population: active GUARDS with no licence date at all (they are on no calendar, so the due-rows RPC never
// returns them). It reads doc201_licence_no_date_rows (same shape, same service-role-only rule, 7 params, no dates) and nothing else
// changes: same scope rules, same pages, same exports. Its rows carry licenceExpiryDate / lastNoticeAt = null.

import { addDaysPHT, monthBoundsPHT } from '@/lib/datetime/pht'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'

export type LicenceListParams = {
  /** window=nodate: guards with no licence date (doc201_licence_no_date_rows); from / to are null and expiredOnly false in this mode. */
  noDate: boolean
  from: string | null
  to: string | null
  expiredOnly: boolean
  includePending: boolean
  detachmentId: string | null
  q: string | null
  sort: string
  page: number
  perPage: number
}

export type LicenceListScope = { all: true } | { all: false; detachmentIds: string[] }

export type LicenceRow = {
  employeeId: string
  fullName: string
  guardCode: string | null
  status: string
  detachmentId: string | null
  detachmentName: string | null
  /** The detachment's Detachment Commander (null = none set). Filled by withDetachmentCommanders for the screens and downloads that show it; the RPC rows carry null. */
  commanderName: string | null
  /** null only in the no-licence-date list. */
  licenceExpiryDate: string | null
  renewalInReview: boolean
  submissionMarkerMissing: boolean
  hardCopyState: string | null
  lastNoticeAt: string | null
}

export const LICENCE_PER_PAGE_OPTIONS = TABLE_PER_PAGE_OPTIONS
export const LICENCE_DEFAULT_PER_PAGE = DEFAULT_TABLE_PER_PAGE
export const LICENCE_DEFAULT_SORT = 'expiry:asc'
/**
 * Most ticked guards (`ids=`) one PDF / Excel download accepts; the Licences table disables the controls past it. The ids ride a GET URL at
 * about 39 bytes each (uuid + an encoded comma): 200 is ~7.8 KB, which fits Vercel's ~14 KB URL and Node's 16 KB header limits (500 did not).
 * Same cap the critical-incident export had on its ?ids= link before it moved to POST.
 */
export const MAX_TICKED_LICENCES = 200
/** Rows per RPC call when an export reads everything. */
export const LICENCE_EXPORT_CHUNK = 1000

// Mirrors the p_sort allowlist of doc201_licence_due_rows (20270106100000). hard_copy has no state in the no-date list, so (like expiry) it
// is not offered there: parseLicenceListParams turns it into name:asc.
const SORT_KEYS = ['expiry', 'name', 'detachment', 'code', 'status', 'renewal', 'hard_copy'] as const
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/
const YM = /^(\d{4})-(\d{2})$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A real calendar date "YYYY-MM-DD" or null (2026-02-30 is not one). */
function validYmd(raw: string | undefined): string | null {
  const m = raw ? YMD.exec(raw) : null
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
  return d.toISOString().slice(0, 10) === raw ? raw : null
}

function validMonth(raw: string | undefined): string | null {
  const m = raw ? YM.exec(raw) : null
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? raw! : null
}

/** Untrusted `key:dir` -> an allowlisted sort; anything else is the default. */
export function parseLicenceSort(raw: string | string[] | undefined): string {
  const [key, dir] = (typeof raw === 'string' ? raw : '').split(':')
  return (SORT_KEYS as readonly string[]).includes(key) && (dir === 'asc' || dir === 'desc') ? `${key}:${dir}` : LICENCE_DEFAULT_SORT
}

/**
 * URL params mirror the calendar links: `month=YYYY-MM` (+ `from=YYYY-MM-DD` for the current month, so a licence expiring today stays in
 * it), `window=expired|nodate|7|14|30|60|90` (wins over month), `pending=0|1`, `detachment`, `q`, `sort`, `page`, `per_page` (10/15/25/50/100).
 * Bounds are inclusive. `today` is the request's PHT today.
 */
export function parseLicenceListParams(sp: Record<string, string | undefined>, today: string): LicenceListParams {
  let from: string | null = null
  let to: string | null = null
  let expiredOnly = false
  let noDate = false

  const month = validMonth(sp.month)
  const fromParam = validYmd(sp.from)
  if (month) {
    const b = monthBoundsPHT(month)
    from = b.from
    to = addDaysPHT(b.to, -1)
    if (fromParam && fromParam >= from && fromParam <= to) from = fromParam
  } else if (fromParam) {
    from = fromParam
  }

  if (sp.window === 'expired') {
    expiredOnly = true
    from = null
    to = null
  } else if (sp.window === '7' || sp.window === '14' || sp.window === '30' || sp.window === '60' || sp.window === '90') {
    from = today
    to = addDaysPHT(today, Number(sp.window))
  }

  // No licence date: a different population, so no date bounds apply and the Expiry and Hard copy sorts have nothing to sort (they fall back to name).
  if (sp.window === 'nodate') {
    noDate = true
    expiredOnly = false
    from = null
    to = null
  }

  const perPageRaw = Number(sp.per_page)
  const perPage = LICENCE_PER_PAGE_OPTIONS.includes(perPageRaw) ? perPageRaw : LICENCE_DEFAULT_PER_PAGE
  const pageRaw = Number(sp.page)
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1
  const q = (sp.q ?? '').trim().slice(0, 100)

  let sort = parseLicenceSort(sp.sort)
  if (noDate && (sort.startsWith('expiry:') || sort.startsWith('hard_copy:'))) sort = 'name:asc'

  return {
    noDate,
    from,
    to,
    expiredOnly,
    includePending: sp.pending === '1',
    detachmentId: sp.detachment && UUID.test(sp.detachment) ? sp.detachment : null,
    q: q === '' ? null : q,
    sort,
    page,
    perPage,
  }
}

/** The (p_scope, p_all) the RPC gets, or null when the answer is already "nothing" (no database call). */
function rpcScope(p: LicenceListParams, scope: LicenceListScope): { pScope: string[] | null; pAll: boolean } | null {
  if (scope.all) return p.detachmentId ? { pScope: [p.detachmentId], pAll: false } : { pScope: null, pAll: true }
  if (scope.detachmentIds.length === 0) return null
  if (p.detachmentId) return scope.detachmentIds.includes(p.detachmentId) ? { pScope: [p.detachmentId], pAll: false } : null
  return { pScope: scope.detachmentIds, pAll: false }
}

type RpcRow = {
  employee_id: string
  full_name: string
  guard_code: string | null
  status: string
  detachment_id: string | null
  detachment_name: string | null
  licence_expiry_date: string | null
  renewal_in_review: boolean
  submission_marker_missing: boolean
  hard_copy_state: string | null
  last_notice_at: string | null
  total_count: number | string
}

const toRow = (r: RpcRow): LicenceRow => ({
  employeeId: r.employee_id,
  fullName: r.full_name,
  guardCode: r.guard_code,
  status: r.status,
  detachmentId: r.detachment_id,
  detachmentName: r.detachment_name,
  commanderName: null,
  licenceExpiryDate: r.licence_expiry_date,
  renewalInReview: r.renewal_in_review,
  submissionMarkerMissing: r.submission_marker_missing,
  hardCopyState: r.hard_copy_state,
  lastNoticeAt: r.last_notice_at,
})

async function fetchPage(
  admin: any, today: string, p: LicenceListParams, s: { pScope: string[] | null; pAll: boolean }, limit: number, offset: number,
): Promise<{ rows: LicenceRow[]; total: number }> {
  const fn = p.noDate ? 'doc201_licence_no_date_rows' : 'doc201_licence_due_rows'
  // The no-date RPC takes no dates (it has nothing to compare them with): exactly its 7 params.
  const common = { p_include_pending: p.includePending, p_scope: s.pScope, p_all: s.pAll, p_search: p.q, p_sort: p.sort, p_limit: limit, p_offset: offset }
  const { data, error } = await admin.rpc(fn, p.noDate ? common : {
    p_today: today,
    p_from: p.from,
    p_to: p.to,
    p_expired_only: p.expiredOnly,
    ...common,
  })
  if (error) throw new Error(`${fn} failed`)
  const raw = (data ?? []) as RpcRow[]
  return { rows: raw.map(toRow), total: raw.length > 0 ? Number(raw[0].total_count) : 0 }
}

/** One page (p.page / p.perPage). Past the last page: no rows but the real total, so the caller can clamp. */
export async function loadLicenceRows(
  admin: any, today: string, p: LicenceListParams, scope: LicenceListScope,
): Promise<{ rows: LicenceRow[]; total: number }> {
  const s = rpcScope(p, scope)
  if (!s) return { rows: [], total: 0 }
  const offset = (p.page - 1) * p.perPage
  const res = await fetchPage(admin, today, p, s, p.perPage, offset)
  if (res.rows.length === 0 && offset > 0) return { rows: [], total: (await fetchPage(admin, today, p, s, 1, 0)).total }
  return res
}

/** One pass over every chunk; null when the chunks disagree (a guard seen twice, or the total moving), i.e. the list changed under the read. */
async function readAllChunks(
  admin: any, today: string, p: LicenceListParams, s: { pScope: string[] | null; pAll: boolean },
): Promise<LicenceRow[] | null> {
  const out: LicenceRow[] = []
  const seen = new Set<string>()
  let total: number | null = null
  while (total === null || out.length < total) {
    const res = await fetchPage(admin, today, p, s, LICENCE_EXPORT_CHUNK, out.length)
    if (total !== null && res.total !== total) return null
    total = res.total
    if (res.rows.length === 0) break
    for (const r of res.rows) {
      if (seen.has(r.employeeId)) return null
      seen.add(r.employeeId)
    }
    out.push(...res.rows)
  }
  return out.length === (total ?? 0) ? out : null
}

/**
 * Every row of the filtered list, ignoring page / perPage, in pages of LICENCE_EXPORT_CHUNK (no 1,000-row ceiling; h18). Fails closed.
 * Each chunk is its own RPC over mutable licence dates, so an edit between two chunks can move a guard across the boundary (returned
 * twice, another dropped, count still right): any inconsistency restarts the whole read once, then throws.
 */
export async function loadAllLicenceRows(
  admin: any, today: string, p: LicenceListParams, scope: LicenceListScope,
): Promise<LicenceRow[]> {
  const s = rpcScope(p, scope)
  if (!s) return []
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows = await readAllChunks(admin, today, p, s)
    if (rows) return rows
  }
  throw new Error(`${p.noDate ? 'doc201_licence_no_date_rows' : 'doc201_licence_due_rows'} returned an incomplete list`)
}

/**
 * How many guards the "No licence date" window would list under the same detachment + pending filters and scope (the search box is ignored:
 * the window's label counts the population, not the search). null when it could not be read: a badge must never fail the page, so unlike the
 * list reads this logs and swallows the error. An empty / out-of-scope portal scope is 0 without a call.
 */
export async function loadNoDateCount(
  admin: any, today: string, p: LicenceListParams, scope: LicenceListScope,
): Promise<number | null> {
  const probe: LicenceListParams = { ...p, noDate: true, from: null, to: null, expiredOnly: false, q: null, sort: 'name:asc', page: 1 }
  const s = rpcScope(probe, scope)
  if (!s) return 0
  try {
    return (await fetchPage(admin, today, probe, s, 1, 0)).total
  } catch (error) {
    // Fail-soft, but not silent: a permanently broken count (missing function, lost grant, timeout) must show in the logs.
    console.error('[doc201] loadNoDateCount', { error })
    return null
  }
}
