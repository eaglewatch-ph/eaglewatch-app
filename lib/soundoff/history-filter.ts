// lib/soundoff/history-filter.ts
//
// WHICH guard sound-offs the Sound-off History page shows — the detachment scope,
// the filter-bar narrowing (client / det / sa) and the date window — as ONE rule
// shared by the page (app/dashboard/reports/guard/soundoff/page.tsx) and its raw CSV
// export next to it. Same pattern as lib/detachments/remediation-loader.ts: the
// export re-runs the page's own logic, so the file can never cover rows the screen
// did not (or miss rows it did). The pure resolver is unit-tested; the loaders are
// the page's own reads, moved here unchanged.
import { checkRead, ScopeReadError } from '@/lib/export/scope-read'
import { intersectAllowed } from '@/lib/dtr-scope'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isServedInPeriod, loadClosedPeriods, servedOrFilter, type ClosedPeriod } from '@/lib/detachments/served-on'

/** Matches no detachment: "this filter selects nothing" without an empty `.in()`. */
export const NO_MATCH_DET_ID = '00000000-0000-0000-0000-000000000000'

/**
 * The detachments a viewer's filters resolve to. `null` = unconstrained (admin with
 * no filters). Order of application (identical to the page):
 *   1. `det` wins over `client`; `client` = that client's active detachments plus its closed ones served in the window (loadClientHistoryDetachments)
 *   2. `sa` narrows to that SA's detachments (intersected with 1 when present)
 *   3. a scoped viewer (SA / supervisor) is intersected with THEIR assignments last
 *      — so a foreign `det` / `client` / `sa` can only ever shrink the result.
 * Anything that comes out empty becomes [NO_MATCH_DET_ID].
 */
export function resolveHistoryDetachmentIds(input: {
  det?: string | null
  client?: string | null
  /** Active detachments (any client is fine; filtered by `client_id` here). */
  clientDetachments: ReadonlyArray<{ id: string; client_id?: string | null }>
  /** The picked SA's detachment ids; null when no `sa` filter is set. */
  saDetachmentIds: readonly string[] | null
  /** The viewer's own assignments; null when unscoped (true admin). */
  scopedDetachmentIds: readonly string[] | null
}): string[] | null {
  let filterDetIds: string[] | null = null
  if (input.det) {
    filterDetIds = [input.det]
  } else if (input.client) {
    filterDetIds = input.clientDetachments.filter((d) => d.client_id === input.client).map((d) => d.id)
    if (filterDetIds.length === 0) filterDetIds = [NO_MATCH_DET_ID]
  }
  if (input.saDetachmentIds !== null) {
    const saIds = input.saDetachmentIds
    if (saIds.length === 0) {
      filterDetIds = [NO_MATCH_DET_ID]
    } else if (filterDetIds === null) {
      filterDetIds = [...saIds]
    } else {
      filterDetIds = intersectAllowed(filterDetIds, [...saIds])
      if (filterDetIds.length === 0) filterDetIds = [NO_MATCH_DET_ID]
    }
  }

  let effective: string[] | null = filterDetIds
  if (input.scopedDetachmentIds !== null) {
    effective = filterDetIds === null
      ? [...input.scopedDetachmentIds]
      : intersectAllowed(filterDetIds, [...input.scopedDetachmentIds])
    if (effective.length === 0) effective = [NO_MATCH_DET_ID]
  }
  return effective
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const isDay = (s: string | null | undefined): s is string => !!s && DAY_RE.test(s) && addDaysPHT(s, 0) === s

/** Served on at least one day of [from, to] (to defaults to the last day). isServedInPeriod has no window cap, so a long window
 *  (the 93-day export) is a single call: a closed stretch at the start does not hide the days served after it. */
function servedInWindow(
  d: { id: string; status: string; end_date: string | null },
  closures: readonly ClosedPeriod[],
  from: string,
  to: string | null,
): boolean {
  if (!d.end_date) return false
  const last = to && to < d.end_date ? to : d.end_date
  return isServedInPeriod(d, closures, from, last)
}

/**
 * The client filter's detachments, for the page and its raw CSV export: the client's ACTIVE stores plus its auto-closed stores
 * that were served at some point in the From..To window (end_date on or after From, outside any closed period of a reopened
 * store), so the history of a store that has since closed stays reachable. With no valid From the whole past is in the window:
 * every closed store with a last day. A failed read throws (the caller fails closed).
 */
export async function loadClientHistoryDetachments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  clientId: string,
  win: { from?: string | null; to?: string | null },
): Promise<Array<{ id: string; client_id: string | null }>> {
  const from = isDay(win.from) ? win.from : null
  const to = isDay(win.to) ? win.to : null
  const rows = await fetchAllRows<{ id: string; client_id: string | null; status: string; end_date: string | null }>(() =>
    supabase
      // pii-read: open-columns — the filter is built from status, end date and other open columns
      .from('detachments')
      .select('id, client_id, status, end_date')
      .eq('client_id', clientId)
      // Coarse DB filter only (closure intervals are not expressible); the exact rule is the post-filter below.
      .or(servedOrFilter(from ?? '2000-01-01')))
  const terminated = rows.filter((r) => r.status === 'terminated')
  // Without a From there is no window to test against closures: a closed store with a last day was served at some point.
  const closures = from && terminated.length ? await loadClosedPeriods(supabase, terminated.map((r) => r.id)) : []
  return rows
    .filter((r) => r.status !== 'terminated' || (from ? servedInWindow(r, closures, from, to) : !!r.end_date))
    .map((r) => ({ id: r.id, client_id: r.client_id }))
}

/**
 * The viewer's own-site detachments, read from the ONE database definition (viewer_scope_detachment_ids(): own
 * detachment_supervisors ∪ head-client detachments ∪ sa_store_assignments detachments; it answers for the SESSION user, which is
 * who both callers pass). The same set backs the sound-off INSERT policy, so an SA reachable only through a store assignment
 * sees and can select those rows. A FAILED or non-array read throws (ScopeReadError) — it is never reported as "no assignments",
 * which downstream is the empty no-match sentinel and, on the export, a 200 with headers only. [] means the viewer genuinely has
 * none. Coverage stays separate (loadCoverageDetachmentIds), so covering never widens a write.
 */
export async function loadAssignedDetachmentIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  // The rpc answers for the session user (as getHeadClientIds() did); kept so both callers stay unchanged.
  _userId: string,
): Promise<string[]> {
  const res = checkRead(await supabase.rpc('viewer_scope_detachment_ids'), 'assigned detachments')
  if (!Array.isArray(res.data)) throw new ScopeReadError('assigned detachments')
  return [...new Set((res.data as unknown[]).filter((x): x is string => typeof x === 'string'))]
}

/**
 * The detachments of ALL the viewer's non-revoked coverage windows (RPC viewer_coverage_detachment_ids: active sa / supervisor only,
 * [] otherwise). A failed read throws (ScopeReadError), never "no coverage". Reading these is only the detachment gate: RLS keeps
 * each covered row date-limited to the window, and covering confers NO write right (staff-write-access).
 */
export async function loadCoverageDetachmentIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<string[]> {
  const res = checkRead(await supabase.rpc('viewer_coverage_detachment_ids'), 'coverage detachments')
  return Array.isArray(res.data) ? [...new Set((res.data as unknown[]).filter((x): x is string => typeof x === 'string'))] : []
}

/**
 * The detachments a SCOPED viewer's History / export may read: their assignments (own ∪ head clients) plus the stores they cover
 * (R2-5; a coverer with no ordinary assignment sees in-window rows of the covered store only). `assigned` is also the own-site set
 * the write rights use — coverage is never part of it.
 */
export async function loadHistoryScopeDetachmentIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<{ assigned: string[]; coverage: string[]; scoped: string[] }> {
  const assigned = await loadAssignedDetachmentIds(supabase, userId)
  const coverage = await loadCoverageDetachmentIds(supabase)
  return { assigned, coverage, scoped: [...new Set([...assigned, ...coverage])] }
}

/**
 * The detachments one SA (employee id) is assigned to; a failed read throws. OWN assignments only —
 * deliberately NO head-SA union: it answers for an arbitrary employee id (the `sa=` narrowing), not
 * the session user, so a peer's head grant must never widen another SA's list.
 */
export async function loadSaDetachmentIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saEmployeeId: string,
): Promise<string[]> {
  const res = checkRead(await supabase
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', saEmployeeId), 'SA detachments')
  return ((res.data ?? []) as { detachment_id: string }[]).map((a) => a.detachment_id)
}

/** The page's From / To bounds (PHT days) on `submitted_at`. Returns the same builder. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySoundoffWindow(q: any, from?: string | null, to?: string | null): any {
  let out = q
  if (from) out = out.gte('submitted_at', phtDayBoundsUtc(from).gteUtc)
  if (to) out = out.lte('submitted_at', phtDayBoundsUtc(to).lteUtc)
  return out
}
