// lib/doc201/copy-status.ts
// Typed server loaders over the hard / soft copy projection RPCs (20261109150100). SECURITY INVOKER functions: pass the CALLER's
// client so RLS applies (a scope the caller cannot read yields no rows, never "missing"). `today` is a required PHT day key from the
// page (getRequestTodayPHT), never read here (invariant #5). The pure badge helpers live in ./copy-badges (client-safe).

import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import type {
  CancelledPaperRow, CopyListRow, CopyStatusRow, HardCopyCountsRow, PromiseDeliveryRow,
} from '@/lib/doc201/copy-badges'

export type CopyFilter = 'hard_missing' | 'soft_missing' | 'both_missing' | 'promised' | 'promise_overdue' | 'with_supervisor'

export type CopyStatusArgs = {
  today: string
  detachmentId?: string | null
  employeeIds?: string[] | null
  filter?: CopyFilter | null
  sort?: string | null
}

/** RPC page size of the list loader (the RPC pages with a unique tiebreak; exports loop with offset). */
export const COPY_STATUS_PAGE = 100

/** The RPC's own cap (doc201_copy_status accepts p_limit 1..1000; 20261109150100): the page size of the export loaders that still page
 *  (a whole projection narrowed to one guard, e.g. the records CSV). Every page recomputes and sorts the entire projection, so ten times fewer
 *  pages is ten times fewer full-projection calls; a whole-projection read uses loadCopyStatusSnapshot instead (#1894). */
export const COPY_STATUS_EXPORT_PAGE = 1000

export async function loadCopyStatus(
  // wholeFile: one guard's whole file, the types whose originals are not chased included (the profile card, HR's due-date dialog).
  supabase: any, args: CopyStatusArgs & { limit?: number; offset?: number; wholeFile?: boolean },
): Promise<CopyStatusRow[]> {
  const params = {
    p_today: args.today,
    p_detachment_id: args.detachmentId ?? null,
    p_employee_ids: args.employeeIds ?? null,
    p_filter: args.filter ?? null,
    p_sort: args.sort ?? null,
    p_limit: args.limit ?? COPY_STATUS_PAGE,
    p_offset: args.offset ?? 0,
  }
  let { data, error } = await supabase.rpc('doc201_copy_status', args.wholeFile ? { ...params, p_whole_file: true } : params)
  // before 20270306102000 there is no p_whole_file (PGRST202) and nothing is left out
  if (args.wholeFile && error?.code === 'PGRST202') ({ data, error } = await supabase.rpc('doc201_copy_status', params))
  if (error) throw error
  return (data ?? []) as CopyStatusRow[]
}

/**
 * Every page of the projection: loops the RPC's limit / offset until a short page. `pageSize` defaults to COPY_STATUS_PAGE (on-screen
 * lists); a caller that must page a narrow scope in bigger steps passes COPY_STATUS_EXPORT_PAGE (1000, the RPC's cap). Separate statements:
 * a receipt recorded between two pages can move a row across a boundary, so a whole-projection EXPORT reads loadCopyStatusSnapshot instead.
 */
export async function loadAllCopyStatus(supabase: any, args: CopyStatusArgs, pageSize: number = COPY_STATUS_PAGE): Promise<CopyStatusRow[]> {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > COPY_STATUS_EXPORT_PAGE) throw new RangeError('loadAllCopyStatus: pageSize must be 1..1000')
  const out: CopyStatusRow[] = []
  for (let offset = 0; ; offset += pageSize) {
    const page = await loadCopyStatus(supabase, { ...args, limit: pageSize, offset })
    out.push(...page)
    if (page.length < pageSize) return out
  }
}

/**
 * The WHOLE filtered projection in ONE statement (doc201_copy_status_snapshot, 20261123100000, #1894): one snapshot, so no row is dropped or
 * listed twice by a write landing between pages, and the projection is computed once instead of once per page (~1.1 s against ~5 s of paging
 * on production). Rows come in doc201_copy_status's default order (employee_id, doc_key, lane) with exactly its columns. For a reader that
 * needs every column of the whole projection: the records CSV export (records-copy.ts loadCopyScope with forExport). The list and pack
 * readers (Hard copies and Bring original packs, the records ?copy= cohort on screen, the Overview lists) read loadCopyStatusList, the same
 * statement over 23 columns (#3381). Sorted, limit/offset or employee-id reads stay on loadCopyStatus / loadAllCopyStatus. Fails closed: an RPC error or a payload that is not an array throws, never an empty or partial result.
 */
export async function loadCopyStatusSnapshot(
  supabase: any, args: { today: string; detachmentId?: string | null; filter?: CopyFilter | null },
): Promise<CopyStatusRow[]> {
  const { data, error } = await supabase.rpc('doc201_copy_status_snapshot', {
    p_today: args.today,
    p_detachment_id: args.detachmentId ?? null,
    p_filter: args.filter ?? null,
  })
  if (error) throw error
  if (!Array.isArray(data)) throw new Error('doc201_copy_status_snapshot: expected a JSON array')
  return data as CopyStatusRow[]
}

/**
 * The same whole filtered projection as loadCopyStatusSnapshot (same rows, same order, same one-statement snapshot) but each row carries only
 * the 23 columns of CopyListRow (doc201_copy_status_list, 20270128100200, #3381): the full snapshot builds ~18 MB of jsonb in database memory
 * per call on production, and these readers never use most of it. For the Hard copies and Bring original packs, the Overview outstanding and
 * promise lists and the records ?copy= cohort on screen; the records CSV needs every column and stays on loadCopyStatusSnapshot. Fails
 * closed exactly like the snapshot loader.
 */
export async function loadCopyStatusList(
  supabase: any, args: { today: string; detachmentId?: string | null; filter?: CopyFilter | null },
): Promise<CopyListRow[]> {
  const { data, error } = await supabase.rpc('doc201_copy_status_list', {
    p_today: args.today,
    p_detachment_id: args.detachmentId ?? null,
    p_filter: args.filter ?? null,
  })
  if (error) throw error
  if (!Array.isArray(data)) throw new Error('doc201_copy_status_list: expected a JSON array')
  return data as CopyListRow[]
}

const GUARD_CHUNK = 50

/**
 * Every projection row of a set of guards (chunks of 50 ids per RPC call: never 100+ UUIDs in one request, h12). The portal
 * grids use it for the guards they render; the RPC's RLS still decides what the caller may see.
 */
export async function loadCopyStatusForGuards(supabase: any, employeeIds: string[], today: string): Promise<CopyStatusRow[]> {
  const ids = [...new Set(employeeIds)]
  const out: CopyStatusRow[] = []
  for (let i = 0; i < ids.length; i += GUARD_CHUNK) {
    out.push(...await loadAllCopyStatus(supabase, { today, employeeIds: ids.slice(i, i + GUARD_CHUNK) }))
  }
  return out
}

/** The exact row count of loadCopyStatus for the same arguments (same predicate, same filter). */
export async function loadCopyStatusCount(supabase: any, args: CopyStatusArgs): Promise<number> {
  const { data, error } = await supabase.rpc('doc201_copy_status_count', {
    p_today: args.today,
    p_detachment_id: args.detachmentId ?? null,
    p_employee_ids: args.employeeIds ?? null,
    p_filter: args.filter ?? null,
  })
  if (error) throw error
  return Number(data ?? 0)
}

/**
 * Per detachment x doc key x lane counts: hard missing, promised, overdue, with supervisor. bigint arrives as number/string.
 * One call to doc201_hard_copy_counts_by_detachment_json (20261111150000): ONE execution on ONE snapshot, returned as a single jsonb array
 * that the 1,000-row API cap does not apply to. Until that migration is applied (the app may deploy first) the RPC is missing (PGRST202 /
 * 42883) and the loader falls back to paging the table function, which re-runs the projection once per 1,000 rows (#1765). Any other
 * error throws, so the card says "couldn't load" and never 0.
 */
export async function loadHardCopyCountsByDetachment(supabase: any, today: string): Promise<HardCopyCountsRow[]> {
  const { data: json, error } = await supabase.rpc('doc201_hard_copy_counts_by_detachment_json', { p_today: today })
  let data: Record<string, unknown>[]
  if (!error) {
    // The function COALESCEs to '[]', so anything but an array is a malformed answer, not "no rows".
    if (!Array.isArray(json)) throw new Error('doc201_hard_copy_counts_by_detachment_json returned a non-array')
    data = json as Record<string, unknown>[]
  } else if (error.code === 'PGRST202' || error.code === '42883') {
    console.warn('[doc201] counts json rpc not deployed, paging the table function', { code: error.code })
    // One row per detachment x doc key x lane: far past the 1,000-row API cap at launch (h18), so page it on its unique group key.
    data = await fetchAllRows<Record<string, unknown>>(
      () => supabase.rpc('doc201_hard_copy_counts_by_detachment', { p_today: today }),
      1000, { tiebreak: ['detachment_id', 'doc_key', 'lane'] },
    )
  } else {
    throw new FetchAllRowsError(error)
  }
  return toCountsRows(data)
}

/** bigint arrives as number or string: normalise one counts group per row. */
function toCountsRows(data: Record<string, unknown>[]): HardCopyCountsRow[] {
  return data.map((r) => ({
    detachment_id: r.detachment_id as string,
    doc_key: r.doc_key as string,
    lane: r.lane as HardCopyCountsRow['lane'],
    hard_missing: Number(r.hard_missing ?? 0),
    promised: Number(r.promised ?? 0),
    overdue: Number(r.overdue ?? 0),
    with_supervisor: Number(r.with_supervisor ?? 0),
  }))
}

/** The Overview's Hard copies card (counts) and headline tile (past-due total) read together. pastDue null = that figure could not be read (the tile says so, never 0). */
export type HardCopyOverview = { counts: HardCopyCountsRow[]; pastDue: number | null }

/**
 * The card's counts AND the headline tile's past-due total from ONE call to doc201_hard_copy_overview_json (20261207100000, #2064): one run of
 * the projection instead of two. past_due_total is the tile's own predicate (doc201_copy_status_count 'promise_overdue': no detachment / expiry
 * filter), which is NOT the sum of the counts' overdue column. A malformed answer throws; a total that is not a number leaves pastDue null with
 * the counts intact (never 0). Until the migration is applied (the app may deploy first) the RPC is missing (PGRST202 / 42883) and the loader
 * falls back to the two older reads (counts, then the count RPC, whose failure alone leaves pastDue null). Any other error throws.
 */
export async function loadHardCopyOverview(supabase: any, today: string): Promise<HardCopyOverview> {
  const { data, error } = await supabase.rpc('doc201_hard_copy_overview_json', { p_today: today })
  if (error) {
    if (error.code !== 'PGRST202' && error.code !== '42883') throw new FetchAllRowsError(error)
    console.warn('[doc201] overview json rpc not deployed, reading counts and past-due total separately', { code: error.code })
    const [counts, pastDue] = await Promise.all([
      loadHardCopyCountsByDetachment(supabase, today),
      loadCopyStatusCount(supabase, { today, filter: 'promise_overdue' }).catch((e: unknown) => {
        console.error('[doc201] loadHardCopyOverview past-due fallback', { error: e })
        return null
      }),
    ])
    return { counts, pastDue }
  }
  // The function always builds both keys, so anything else is a malformed answer, not "no rows".
  const o = data as { counts?: unknown; past_due_total?: unknown } | null
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.counts)) throw new Error('doc201_hard_copy_overview_json returned a malformed answer')
  const total = o.past_due_total
  return {
    counts: toCountsRows(o.counts as Record<string, unknown>[]),
    pastDue: typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null,
  }
}

/** Paper received for a rejected / withdrawn renewal (the HR return-to-guard list). */
export async function loadCancelledPaper(
  supabase: any, args: { today: string; detachmentId?: string | null; includeCarried?: boolean },
): Promise<CancelledPaperRow[]> {
  const { data, error } = await supabase.rpc('doc201_cancelled_paper', {
    p_today: args.today,
    p_detachment_id: args.detachmentId ?? null,
    p_include_carried: args.includeCarried ?? false,
  })
  if (error) throw error
  return (data ?? []) as CancelledPaperRow[]
}

const DELIVERY_CHUNK = 100
/** The API row cap (supabase/config.toml max_rows): a response this long may have been cut. */
const API_ROW_CAP = 1000

/**
 * Delivery state of promise reminders for HR (R9-8): `doc201_promise_delivery_state(p_promise_ids uuid[])`, SECURITY DEFINER and gated
 * inside on the admin tier + 201 view, returning only state / sent_at / attempts. The function belongs to the notifications task; until
 * it is deployed the call fails with 42883 and this loader degrades to "no delivery information" instead of breaking the page.
 */
export async function loadPromiseDeliveryState(supabase: any, promiseIds: string[]): Promise<Map<string, PromiseDeliveryRow>> {
  const ids = [...new Set(promiseIds)]
  const out = new Map<string, PromiseDeliveryRow>()
  // The function returns one row per promise x kind x recipient x channel (an overdue promise easily has 6+), so a chunk can pass the
  // 1,000-row API cap and be cut silently (h18). Its rows carry no unique key to page on, so a response that reaches the cap is read
  // again as two halves of the ids until every response is short (a single id cannot be split, and never nears the cap).
  const readIds = async (chunk: string[]): Promise<'undeployed' | void> => {
    const { data, error } = await supabase.rpc('doc201_promise_delivery_state', { p_promise_ids: chunk })
    if (error) {
      if (error.code === '42883' || error.code === 'PGRST202') return 'undeployed'   // not deployed yet: no delivery column
      throw error
    }
    const got = (data ?? []) as PromiseDeliveryRow[]
    if (got.length >= API_ROW_CAP && chunk.length > 1) {
      const mid = Math.ceil(chunk.length / 2)
      if (await readIds(chunk.slice(0, mid)) === 'undeployed') return 'undeployed'
      return readIds(chunk.slice(mid))
    }
    for (const r of got) out.set(r.promise_id, { ...r, attempts: Number(r.attempts ?? 0) })
  }
  for (let i = 0; i < ids.length; i += DELIVERY_CHUNK) {
    if (await readIds(ids.slice(i, i + DELIVERY_CHUNK)) === 'undeployed') return out
  }
  return out
}
