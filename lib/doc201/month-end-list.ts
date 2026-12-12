// lib/doc201/month-end-list.ts
// The month-end list page and its Excel twin (#2048): the saved rows of one frozen month plus today's live status for each, read through
// public.doc201_month_end_list (SQL does the Today work and the Today filter BEFORE it pages). Everything here fails closed: an unreadable month, page
// or total is `{ state: 'error' }`, never an empty list that reads as "nobody was outstanding".

import { DOC201_GRID_KEYS, parseDocTypesParam, type Doc201GridKey } from './expiry'
import { DOC201_MONTH_LIST_FROM } from './expired-history'
import { TERMINAL_STATUSES } from '@/lib/episodes/types'

export const MONTH_END_PAGE_SIZE = 10
/** The RPC clamps p_limit to 1000; the export reads the saved population in pages of this size. */
export const MONTH_END_EXPORT_CHUNK = 1000
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const Q_MAX = 100

export type MonthEndItem = {
  employeeId: string
  guardName: string
  employeeNo: string | null
  detachmentId: string | null
  detachmentName: string | null
  docKey: Doc201GridKey
  recordId: string | null
  outstandingExpiry: string | null
  proof: 'expired_record' | 'renewal_event'
  pendingRenewal: boolean
}

export type TodayStatus =
  | { kind: 'renewed'; validTo: string }
  | { kind: 'pending' }
  | { kind: 'outstanding' }
  | { kind: 'left' }
  | { kind: 'moved' }
  | { kind: 'deleted' }

export type TodayNow = {
  exists: boolean
  status: string | null
  detachmentId: string | null
  detachmentName: string | null
  currentExpiry: string | null
  pendingRenewal: boolean
  /** Whether the caller's read scope covers the guard's document records (doc201_caller_reads_guard_docs: RLS follows the guard's CURRENT detachment); a guard outside it is not a guard without a record. */
  readsGuardDocs: boolean
}

/**
 * Where one saved row stands today. The pure mirror of the Today CASE in doc201_month_end_list (the page reads SQL's answer; this is what the rules
 * are, tested row by row). Order: deleted > left > moved > pending > renewed > outstanding. `moved` (#2980) = a non-LESC document of a guard whose documents the caller cannot read (read scope, not row presence) while the guard is at another detachment than the saved one: a supervisor of the old detachment cannot tell whether it was renewed, so it is never reported as outstanding. `movedTo` is the current detachment's name, only when it differs
 * from the one the row was saved under.
 */
export function todayStatus(item: MonthEndItem, now: TodayNow, today: string): TodayStatus & { movedTo: string | null } {
  const movedTo = now.exists && now.detachmentId !== item.detachmentId && now.detachmentName ? now.detachmentName : null
  if (!now.exists) return { kind: 'deleted', movedTo: null }
  if (now.status && (TERMINAL_STATUSES as readonly string[]).includes(now.status)) return { kind: 'left', movedTo }
  if (item.docKey !== 'lesc' && !now.readsGuardDocs && now.detachmentId !== item.detachmentId) return { kind: 'moved', movedTo }
  if (now.pendingRenewal) return { kind: 'pending', movedTo }
  if (now.currentExpiry && now.currentExpiry >= today && (item.outstandingExpiry == null || now.currentExpiry > item.outstandingExpiry)) {
    return { kind: 'renewed', validTo: now.currentExpiry, movedTo }
  }
  return { kind: 'outstanding', movedTo }
}

/** `nowAt` = the name of the detachment the guard is at today (null when deleted or unassigned); `movedTo` = that name only when it differs from the saved one. */
export type MonthEndRow = MonthEndItem & { today: TodayStatus; movedTo: string | null; nowAt: string | null }

export type MonthEndFilters = {
  docs: Doc201GridKey[] | null
  detachmentId: string | null
  q: string
  today: 'all' | 'outstanding'
  page: number
}

/** `[month]` + the URL's `doc` (comma keys, unknown dropped), `det`, `q`, `today` (`outstanding`), `page`. A bad month is `{ invalid: true }`. */
export function parseMonthEndParams(month: string, sp: URLSearchParams): { month: string; filters: MonthEndFilters } | { invalid: true } {
  if (!MONTH_RE.test(month)) return { invalid: true }
  const det = (sp.get('det') ?? '').trim()
  const page = Number(sp.get('page'))
  return {
    month,
    filters: {
      docs: parseDocTypesParam(sp.get('doc')),
      detachmentId: UUID_RE.test(det) ? det : null,
      q: (sp.get('q') ?? '').trim().slice(0, Q_MAX),
      today: sp.get('today') === 'outstanding' ? 'outstanding' : 'all',
      page: Number.isInteger(page) && page >= 1 ? page : 1,
    },
  }
}

export type MonthEndMarker = {
  method: 'month-end' | 'catch-up'
  frozenAt: string
  /** Set only for a month whose list was rebuilt by the repair. */
  rebuiltAt: string | null
  rebuiltByName: string | null
}

export type NoListReason = 'invalid' | 'not_frozen' | 'before_feature' | 'unavailable'

export type MonthEndListResult =
  | { state: 'ok'; marker: MonthEndMarker; total: number; rows: MonthEndRow[]; page: number }
  | { state: 'no_list'; reason: NoListReason }
  | { state: 'error' }

type RpcRow = {
  employee_id: string; guard_name: string | null; employee_no: string | null; detachment_id: string | null; detachment_name: string | null
  doc_key: string; record_id: string | null; outstanding_expiry: string | null; proof: string; event_id: string | null; pending_renewal: boolean
  today_kind: string; today_valid_to: string | null; today_det_id: string | null; today_det_name: string | null; total_count: number | string
}

const KINDS = new Set(['renewed', 'pending', 'outstanding', 'left', 'moved', 'deleted'])
const KEY_SET = new Set<string>(DOC201_GRID_KEYS)

/** One RPC row → a typed row; null when it is not one this page understands (an unknown kind / key must never render as a status). */
function toRow(r: RpcRow): MonthEndRow | null {
  if (!KINDS.has(r.today_kind) || !KEY_SET.has(r.doc_key) || (r.proof !== 'expired_record' && r.proof !== 'renewal_event')) return null
  const kind = r.today_kind as TodayStatus['kind']
  let today: TodayStatus
  if (kind === 'renewed') {
    if (!r.today_valid_to) return null // a renewed row without its valid-to date is not a row we can show truthfully
    today = { kind, validTo: r.today_valid_to }
  } else {
    today = { kind }
  }
  const movedTo = kind !== 'deleted' && r.today_det_id !== r.detachment_id && r.today_det_name ? r.today_det_name : null
  return {
    employeeId: r.employee_id,
    guardName: r.guard_name ?? '',
    employeeNo: r.employee_no,
    detachmentId: r.detachment_id,
    detachmentName: r.detachment_name,
    docKey: r.doc_key as Doc201GridKey,
    recordId: r.record_id,
    outstandingExpiry: r.outstanding_expiry,
    proof: r.proof,
    pendingRenewal: !!r.pending_renewal,
    today,
    movedTo,
    nowAt: kind === 'deleted' ? null : r.today_det_name,
  }
}

type Marker = MonthEndMarker & { detailCount: number | null }

/** The month's marker, or the reason there is no list. `today` is the page's PHT date: only a month that has ended can have a list. */
async function readMarker(sb: any, month: string, today: string): Promise<{ marker: Marker } | { noList: NoListReason } | { error: true }> {
  if (!MONTH_RE.test(month)) return { noList: 'invalid' }
  if (month < DOC201_MONTH_LIST_FROM) return { noList: 'before_feature' }
  if (month >= today.slice(0, 7)) return { noList: 'not_frozen' } // the current and every future month: nothing is frozen yet
  const { data, error } = await sb
    .from('doc201_expired_history_months')
    .select('month, frozen_at, method, detail_status, detail_count, detail_rebuilt_at, detail_rebuilt_by')
    .eq('month', `${month}-01`)
    .maybeSingle()
  if (error) return { error: true }
  if (!data) return { noList: 'not_frozen' }
  if (data.detail_status !== 'complete') return { noList: 'unavailable' }
  let rebuiltByName: string | null = null
  if (data.detail_rebuilt_at && data.detail_rebuilt_by) {
    // Decoration only: a failed name read drops the name, never the list.
    const { data: p, error: pErr } = await sb.from('profiles').select('full_name').eq('id', data.detail_rebuilt_by).maybeSingle()
    if (!pErr && p?.full_name) rebuiltByName = String(p.full_name)
  }
  return {
    marker: {
      method: data.method === 'catch-up' ? 'catch-up' : 'month-end',
      frozenAt: data.frozen_at,
      rebuiltAt: data.detail_rebuilt_at ?? null,
      rebuiltByName,
      detailCount: data.detail_count == null ? null : Number(data.detail_count),
    },
  }
}

const rpcArgs = (month: string, today: string, f: Pick<MonthEndFilters, 'docs' | 'detachmentId' | 'q'>, todayFilter: 'all' | 'outstanding', limit: number, offset: number) => ({
  p_month: `${month}-01`,
  p_today: today,
  p_docs: f.docs,
  p_detachment_id: f.detachmentId,
  p_q: f.q || null,
  p_today_filter: todayFilter,
  p_limit: limit,
  p_offset: offset,
})

const unfiltered = (f: Pick<MonthEndFilters, 'docs' | 'detachmentId' | 'q'>) => f.docs == null && f.detachmentId == null && !f.q

/** The saved population is exactly detail_count rows; an unfiltered read that disagrees (a mis-scoped read, a partial table) is an error, not a short list. */
const totalAgrees = (m: Marker, f: Pick<MonthEndFilters, 'docs' | 'detachmentId' | 'q'>, todayFilter: 'all' | 'outstanding', total: number) =>
  m.detailCount == null || !unfiltered(f) || todayFilter !== 'all' || total === m.detailCount

function publicMarker(m: Marker): MonthEndMarker {
  return { method: m.method, frozenAt: m.frozenAt, rebuiltAt: m.rebuiltAt, rebuiltByName: m.rebuiltByName }
}

/** One page for the screen: ONE RPC call (the Today filter is applied in SQL before limit / offset). `sb` is the user's server client. */
export async function loadMonthEndListPage(sb: any, month: string, filters: MonthEndFilters, today: string): Promise<MonthEndListResult> {
  try {
    const m = await readMarker(sb, month, today)
    if ('error' in m) return { state: 'error' }
    if ('noList' in m) return { state: 'no_list', reason: m.noList }

    const read = async (page: number) => {
      const { data, error } = await sb.rpc('doc201_month_end_list', rpcArgs(month, today, filters, filters.today, MONTH_END_PAGE_SIZE, (page - 1) * MONTH_END_PAGE_SIZE))
      if (error || !Array.isArray(data)) return null
      return data as RpcRow[]
    }
    let page = filters.page
    let raw = await read(page)
    if (!raw) return { state: 'error' }
    let total = raw.length > 0 ? Number(raw[0].total_count) : 0
    if (raw.length === 0 && page > 1) {
      // Past the last page: an empty page carries no total, so ask for the first row to learn it, then show the real last page.
      const first = await sb.rpc('doc201_month_end_list', rpcArgs(month, today, filters, filters.today, 1, 0))
      if (first.error || !Array.isArray(first.data)) return { state: 'error' }
      total = first.data.length > 0 ? Number(first.data[0].total_count) : 0
      page = Math.max(1, Math.ceil(total / MONTH_END_PAGE_SIZE))
      raw = total > 0 ? await read(page) : []
      if (!raw) return { state: 'error' }
    }
    if (!Number.isFinite(total) || !totalAgrees(m.marker, filters, filters.today, total)) return { state: 'error' }
    const rows: MonthEndRow[] = []
    for (const r of raw) {
      const row = toRow(r)
      if (!row) return { state: 'error' }
      rows.push(row)
    }
    return { state: 'ok', marker: publicMarker(m.marker), total, rows, page }
  } catch {
    return { state: 'error' }
  }
}

/**
 * Every row of the filtered list for the Excel download. It NEVER pages over the Today filter, whose membership can change between two calls (a renewal
 * landing mid-read would shift rows across a page edge): it pages the IMMUTABLE saved population (p_today_filter = 'all' with the doc / detachment / search
 * filters, 1000-row pages on the unique order) and applies the 'outstanding' filter here on each row's own Today status. Fails closed on a page error, a
 * changing total_count, an empty page before total rows were read, a repeated (guard, document) or a short read; the loop is bounded by
 * ceil(total / chunk) + 1 calls (the completeness checks of licence-list.ts readAllChunks).
 */
export async function loadMonthEndListAll(sb: any, month: string, filters: MonthEndFilters, today: string): Promise<MonthEndListResult> {
  try {
    const m = await readMarker(sb, month, today)
    if ('error' in m) return { state: 'error' }
    if ('noList' in m) return { state: 'no_list', reason: m.noList }

    const all: MonthEndRow[] = []
    const seen = new Set<string>()
    let total: number | null = null
    let calls = 0
    let maxCalls = 1
    while (total === null || all.length < total) {
      if (calls >= maxCalls) return { state: 'error' }
      calls++
      const { data, error } = await sb.rpc('doc201_month_end_list', rpcArgs(month, today, filters, 'all', MONTH_END_EXPORT_CHUNK, all.length))
      if (error || !Array.isArray(data)) return { state: 'error' }
      const raw = data as RpcRow[]
      if (raw.length === 0) {
        if (total === null) { total = 0; break } // an empty saved population (or filters that match nothing)
        return { state: 'error' } // an empty page before total rows were read: it carries no count to trust
      }
      const t = Number(raw[0].total_count)
      if (!Number.isFinite(t) || (total !== null && t !== total)) return { state: 'error' }
      if (total === null) { total = t; maxCalls = Math.ceil(t / MONTH_END_EXPORT_CHUNK) + 1 }
      for (const r of raw) {
        const key = `${r.employee_id}|${r.doc_key}`
        if (seen.has(key)) return { state: 'error' }
        seen.add(key)
        const row = toRow(r)
        if (!row) return { state: 'error' }
        all.push(row)
      }
    }
    if (all.length !== (total ?? 0) || !totalAgrees(m.marker, filters, 'all', total ?? 0)) return { state: 'error' }
    const rows = filters.today === 'outstanding' ? all.filter((r) => r.today.kind === 'outstanding') : all
    return { state: 'ok', marker: publicMarker(m.marker), total: rows.length, rows, page: 1 }
  } catch {
    return { state: 'error' }
  }
}
