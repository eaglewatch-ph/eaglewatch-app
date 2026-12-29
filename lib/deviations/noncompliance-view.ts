/**
 * The data layer behind the SA Non-Compliance pages: the `non_compliance_view` RPC (summary + requested pages), the
 * "All" chip's earliest date, the uncached action histories, and the pure row mapper.
 *
 * Cache rules (Codex R0-1/R0-2, replacing `noncompliance-payload.ts`):
 *   - the view is cached 30 s KEYED BY VIEWER + every argument, and a caller reads it only AFTER it authorized that viewer;
 *   - a failed load, or an RPC that returns SQL NULL, is NEVER cached: one statement timeout must not become 30 seconds of
 *     confident zeros, and a reload (the one thing a user tries) must re-attempt;
 *   - action histories are NEVER cached: a reason / for-discipline / approve shows immediately after the revalidate.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  AttendanceDeviation,
  DeviationActionRecord,
  InspectionDeviation,
  UirDeviation,
} from '@/components/reports/NonComplianceDashboard'
import {
  cacheGet,
  cacheSet,
  earliestCacheGet,
  earliestCacheSet,
  noncomplianceEarliestCacheKey,
  noncomplianceViewCacheKey,
} from '@/lib/deviations/cache'
import type { LoadErrorTracker } from '@/lib/deviations/load-error'
import { uirLackingLabel } from '@/lib/deviations/labels'
import { sevenDayDetail, type StreakStartEvidence } from '@/lib/deviations/streak-label'

export type NcCategory = 'attendance' | 'uir' | 'inspection'
export type NcClientKind = 'mcdonalds' | 'planet-sports'

/** Keyset cursor of the export: the last row's position in the page order (row_date DESC, row_at DESC NULLS LAST, row_uid ASC). */
export type NcCursor = { row_date: string; row_at: string | null; row_uid: string }

/** One table's page request. `after` (export keyset) replaces `offset`. */
export type NcPageRequest = { kind: string | null; offset: number; limit: number; after?: NcCursor | null }

/** A row exactly as `non_compliance_view` returns it (`non_compliance_rows` columns). */
export type NcRawRow = {
  category: NcCategory
  kind: string
  row_key: string
  row_uid: string
  guard_id: string | null
  guard_name: string | null
  guard_code: string | null
  detachment_id: string
  detachment_name: string
  sa_id: string | null
  sa_name: string | null
  row_date: string
  row_at: string | null
  shift: string | null
  duty_streak_days: number | null
  off_streak_days: number | null
  streak_start_evidence: StreakStartEvidence | null
  uir_id: string | null
  uir_count: number | null
  inspection_id: string | null
}

export type NcLeader = { guard_id: string; name: string | null; code: string | null; det: string | null; count: number }
export type NcLeaderBoard = { guard_count: number; top: NcLeader[] }

/** What the dashboard needs from the view besides the pages (plain data — it crosses the RSC boundary). */
export type NcSummary = {
  totals: Record<NcCategory, number>
  kindCounts: Record<NcCategory, Record<string, number>>
  /** `leaders[category][kind ?? '*']` */
  leaders: Record<NcCategory, Record<string, NcLeaderBoard>>
}

export function summaryOf(v: NonComplianceViewRaw): NcSummary {
  return { totals: v.totals, kindCounts: v.kind_counts, leaders: v.leaders }
}

export type NcRawDutyWarning = {
  guard_id: string
  guard_name: string
  guard_code: string | null
  detachment_id: string
  detachment_name: string
  sa_name: string | null
  current_streak: number
  latest_work_date: string
  shift: string | null
  streak_bounded: boolean | null
  streak_start_evidence: StreakStartEvidence | null
  action_key: string
}

/** JSONB returned by `non_compliance_view`. `leaders[category]` has '*' (all kinds) and every kind, each zero-filled. */
export type NonComplianceViewRaw = {
  totals: Record<NcCategory, number>
  kind_counts: Record<NcCategory, Record<string, number>>
  leaders: Record<NcCategory, Record<string, NcLeaderBoard>>
  duty_warnings: NcRawDutyWarning[]
  pages: Partial<Record<NcCategory, { total: number; rows: NcRawRow[] }>>
}

/** Every number zero, nothing listed. Returned alongside an error — never on its own. */
export function emptyNonComplianceView(): NonComplianceViewRaw {
  return {
    totals: { attendance: 0, uir: 0, inspection: 0 },
    kind_counts: { attendance: {}, uir: {}, inspection: {} },
    leaders: { attendance: {}, uir: {}, inspection: {} },
    duty_warnings: [],
    pages: {},
  }
}

export type NonComplianceViewArgs = {
  /** The signed-in user (`auth.getUser().id`) — part of the cache key. */
  viewerId: string
  detachmentIds: string[]
  periodStart: string
  periodEnd: string
  clientKind: NcClientKind
  guardId: string | null
  search: string
  pages: Partial<Record<NcCategory, NcPageRequest>>
}

export type NonComplianceViewResult = {
  view: NonComplianceViewRaw
  /** Non-null when the RPC failed (or returned no payload). `view` is then the empty fallback. */
  error: unknown
  /** True when the view came from the in-process cache (no RPC ran). */
  cached: boolean
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

const CATEGORY_ORDER: NcCategory[] = ['attendance', 'uir', 'inspection']

/** The RPC's `p_pages`: only the requested categories, with a stable key order. */
function pagesParam(pages: NonComplianceViewArgs['pages']): Record<string, NcPageRequest> {
  const out: Record<string, NcPageRequest> = {}
  for (const c of CATEGORY_ORDER) {
    const p = pages[c]
    if (!p) continue
    out[c] = p.after
      ? { kind: p.kind, offset: 0, limit: p.limit, after: p.after }
      : { kind: p.kind, offset: p.offset, limit: p.limit }
  }
  return out
}

/**
 * Read the view, preferring the in-process cache. Call it only AFTER the viewer was authorized (the cache is keyed by
 * viewer, but a hit skips the database's own gate).
 *
 * On an RPC error this returns the empty view WITH the error and writes nothing to the cache. A missing `data` with no
 * error (SQL NULL) is treated the same way: an absent payload is not evidence of an empty one.
 * `opts.cache: false` (export batches: 5,000-row payloads that nobody re-reads) neither reads nor writes the cache.
 */
export async function fetchNonComplianceView(
  supabase: SupabaseClient,
  args: NonComplianceViewArgs,
  opts: { cache?: boolean } = {},
): Promise<NonComplianceViewResult> {
  const useCache = opts.cache !== false
  const search = args.search.trim()
  const pages = pagesParam(args.pages)
  const key = noncomplianceViewCacheKey(
    args.viewerId,
    JSON.stringify([args.clientKind, args.periodStart, args.periodEnd, args.guardId, search, [...args.detachmentIds].sort(), pages]),
  )
  if (useCache) {
    const hit = cacheGet<NonComplianceViewRaw>(key)
    if (hit) return { view: hit, error: null, cached: true }
  }

  const { data, error } = await (supabase as AnySupabase).rpc('non_compliance_view', {
    p_detachment_ids: args.detachmentIds,
    p_period_start: args.periodStart,
    p_period_end: args.periodEnd,
    p_client_kind: args.clientKind,
    p_guard_id: args.guardId,
    p_search: search,
    p_pages: pages,
  })

  if (error) return { view: emptyNonComplianceView(), error, cached: false }
  if (!data || typeof data !== 'object' || typeof (data as { totals?: unknown }).totals !== 'object') {
    return {
      view: emptyNonComplianceView(),
      error: new Error('non_compliance_view returned no payload'),
      cached: false,
    }
  }
  const view = data as NonComplianceViewRaw
  if (useCache) cacheSet(key, view)
  return { view, error: null, cached: false }
}

/**
 * The "All" chip's start (a lower bound of every deviation date of the client's whole detachment set). Cached 10 minutes in
 * its own map, per viewer. A failure is NOT fatal — the chip just does not show — so it returns null, is tracked as a
 * non-fatal source when a tracker is given, and is not cached.
 */
export async function fetchNonComplianceEarliest(
  supabase: SupabaseClient,
  args: { viewerId: string; detachmentIds: string[]; clientKind: NcClientKind; track?: LoadErrorTracker },
): Promise<string | null> {
  const key = noncomplianceEarliestCacheKey(args.viewerId, args.clientKind, args.detachmentIds)
  const hit = earliestCacheGet<{ date: string | null }>(key)
  if (hit) return hit.date

  const { data, error } = await (supabase as AnySupabase).rpc('non_compliance_earliest', {
    p_detachment_ids: args.detachmentIds,
    p_client_kind: args.clientKind,
  })
  if (error) {
    args.track?.note('earliest date', error)
    return null
  }
  const date = typeof data === 'string' && data ? data.slice(0, 10) : null
  earliestCacheSet(key, { date })
  return date
}

/** `non_compliance_actions` caps a call at 2,000 keys (raises 22023 above); larger sets are chunked here (Fable F11). */
const ACTION_KEYS_PER_CALL = 2000

type RawAction = {
  id: string
  action_type: DeviationActionRecord['actionType']
  reason: string | null
  submitted_by_name: string | null
  submitted_at: string
}

/**
 * Action histories (notes / for-discipline / approved) for the given deviation keys, scoped by detachment. NEVER cached.
 * RLS decides what each viewer sees. A failure is non-fatal ("deviation notes"): rows render without their notes and the
 * page says so; chunks that succeeded are still returned.
 */
export async function fetchNonComplianceActions(
  supabase: SupabaseClient,
  args: { keys: string[]; detachmentIds: string[]; track?: LoadErrorTracker },
): Promise<{ byKey: Map<string, DeviationActionRecord[]>; error: unknown }> {
  const byKey = new Map<string, DeviationActionRecord[]>()
  const keys = [...new Set(args.keys)]
  if (!keys.length) return { byKey, error: null }

  const chunks: string[][] = []
  for (let i = 0; i < keys.length; i += ACTION_KEYS_PER_CALL) chunks.push(keys.slice(i, i + ACTION_KEYS_PER_CALL))

  let firstError: unknown = null
  const results = await Promise.all(chunks.map(async (chunk) => {
    try {
      return await (supabase as AnySupabase).rpc('non_compliance_actions', {
        p_keys: chunk,
        p_detachment_ids: args.detachmentIds,
      }) as { data: unknown; error: unknown }
    } catch (e) {
      return { data: null, error: e }
    }
  }))
  for (const { data, error } of results) {
    if (error || !data || typeof data !== 'object') {
      firstError ??= error || new Error('non_compliance_actions returned no payload')
      continue
    }
    for (const [key, list] of Object.entries(data as Record<string, RawAction[]>)) {
      byKey.set(key, list.map((a) => ({
        id: a.id,
        actionType: a.action_type,
        reason: a.reason,
        submittedByName: a.submitted_by_name ?? '(unknown)',
        submittedAt: a.submitted_at,
      })))
    }
  }
  if (firstError) args.track?.note('deviation notes', firstError)
  return { byKey, error: firstError }
}

const TIME_FMT = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

/** PHT `HH:mm` of a timestamp, or null (same formatter and rules the legacy loader used). */
function timeFromTimestamp(ts: string | null | undefined): string | null {
  if (!ts) return null
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  return TIME_FMT.format(d)
}

export type NcMapCtx = {
  clientKind: NcClientKind
  /**
   * `canOpenSoundoffInspection(roles)`: when false the inspection rows carry NO href (the table renders plain text rather
   * than a link that would 404). The flag never leaves the server: it only decides whether the href string is set.
   */
  viewerCanOpenInspection: boolean
}

const dutyHref = (guardId: string | null, date: string) => `/dashboard/employees/${guardId}/consecutive-duty?around=${date}`

/**
 * One raw view row → the row the dashboard renders (`id`, `detail`, `href`, `time`, `date`, SA, as the legacy loader built
 * them). Pure: `actions` is attached by the caller from `fetchNonComplianceActions`, keyed by `id` (= `row_key`).
 */
export function mapNcRow(
  r: NcRawRow,
  ctx: NcMapCtx,
): AttendanceDeviation | UirDeviation | InspectionDeviation {
  const common = {
    id: r.row_key,
    rowUid: r.row_uid,
    actions: undefined as DeviationActionRecord[] | undefined,
    guardId: r.guard_id,
    guardName: r.guard_name,
    guardCode: r.guard_code,
    detachmentId: r.detachment_id,
    detachmentName: r.detachment_name,
    saId: r.sa_id,
    saName: r.sa_name,
    date: r.row_date,
    time: timeFromTimestamp(r.row_at),
    shift: r.shift,
  }

  switch (r.kind) {
    case 'unmanned':
      return { ...common, kind: 'unmanned', time: null, shift: r.shift ?? null }
    case 'late_start':
    case 'missing_end':
      return { ...common, kind: r.kind, detail: 'View', href: dutyHref(r.guard_id, r.row_date) }
    case 'seven_day':
      return {
        ...common, kind: 'seven_day', time: null,
        detail: sevenDayDetail(r.duty_streak_days ?? 0, r.streak_start_evidence, r.row_date),
        href: dutyHref(r.guard_id, r.row_date),
      }
    case 'two_off':
      return {
        ...common, kind: 'two_off', time: null,
        detail: `${r.off_streak_days} consecutive day-offs`,
        href: dutyHref(r.guard_id, r.row_date),
      }
    case 'lacking':
    case 'for_revision':
    case 'rejected':
      return {
        ...common, kind: r.kind,
        detail: r.kind === 'lacking' ? `${r.uir_count ?? 0} of 2 filed` : 'View',
        ...(r.kind === 'lacking' ? { badgeLabel: uirLackingLabel(r.uir_count) } : {}),
        href: r.uir_id ? `/dashboard/reports/securityassistant/uir/${r.uir_id}` : dutyHref(r.guard_id, r.row_date),
      }
    default:
      // haircut | uniform | bearing | attitude | logbook | sec_procedures (inspection fan-out): no shift, link only when allowed
      return {
        ...common, kind: r.kind as InspectionDeviation['kind'], shift: null,
        href: ctx.viewerCanOpenInspection
          ? `/dashboard/reports/securityassistant/${ctx.clientKind}/inspection/${r.inspection_id}`
          : undefined,
      }
  }
}

/** The slim projection an Excel export row needs (no actions, no hrefs). */
export type ExportRow = {
  date: string
  time: string | null
  shift: string | null
  kind: string
  guardName: string | null
  guardCode: string | null
  detachmentName: string
  saName: string | null
  detail: string | null
  /** Row-level badge text (UIR lacking: "No UIR" / "1 of 2 UIRs"); the export's Type column prefers it over the kind label. */
  badgeLabel: string | null
}

export function toExportRow(r: NcRawRow, ctx: NcMapCtx): ExportRow {
  const m = mapNcRow(r, ctx)
  return {
    date: m.date,
    time: m.time,
    shift: m.shift,
    kind: m.kind,
    guardName: m.guardName,
    guardCode: m.guardCode,
    detachmentName: m.detachmentName,
    saName: m.saName,
    detail: m.detail ?? null,
    badgeLabel: m.badgeLabel ?? null,
  }
}
