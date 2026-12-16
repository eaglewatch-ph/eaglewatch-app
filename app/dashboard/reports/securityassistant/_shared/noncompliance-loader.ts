import type { SupabaseClient } from '@supabase/supabase-js'
import type { DeviationActionRecord, DeviationPage } from '@/components/reports/NonComplianceDashboard'
import type { DeviationLoadFailure } from '@/lib/deviations/load-error'
import {
  emptyNonComplianceView,
  fetchNonComplianceActions,
  fetchNonComplianceEarliest,
  fetchNonComplianceView,
  mapNcRow,
  summaryOf,
  type NcCategory,
  type NcSummary,
  type NonComplianceViewRaw,
} from '@/lib/deviations/noncompliance-view'
import { resolveNonComplianceScope } from './noncompliance-scope'
import { attachSevenDay } from './noncompliance-seven-day'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type DutyStreakWarning = {
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string
  detachmentName: string
  saName: string | null
  currentStreak: number
  latestWorkDate: string
  shift: string | null
  actions?: DeviationActionRecord[]
}


export type NonComplianceLoadResult = {
  /** Totals, per-kind counts and leaderboards, all computed by the database over the whole period. */
  summary: NcSummary
  /** Page 1 (10 rows, no kind pill) of each table. Empty in `summaryOnly` mode. */
  pages: Record<NcCategory, DeviationPage>
  /** PHT date of the client's earliest deviation record (the "All" chip's start); null when unknown or none. */
  allStart: string | null
  /** The search text this result was computed for. */
  search: string
  dutyWarnings: DutyStreakWarning[]
  /**
   * Stores in scope with no saved shift times on a shift that has a live Start sound-off in the period: Late start is not checked there
   * (the view only judges a saved window). null = not computed or its read failed: the page hides the note, never shows a wrong number.
   */
  lateStartUncheckedStores: number | null
  detachments: { id: string; name: string }[]
  saOptions: { id: string; name: string }[]
  isAdmin: boolean
  /** May this viewer use the SA filter: the admin tier, or a head of THIS client (the same reach the scope applies saFilter for). */
  canFilterBySa: boolean
  currentSaFilter: string | null
  scopeDetachmentIds: string[]
  periodStart: string
  periodEnd: string
  /**
   * Non-null when one of the reads behind this result failed. When
   * `loadError.fatal`, the summary and pages are NOT authoritative — an
   * empty one means "unknown", not "none". Render the failure, never a zero.
   */
  loadError: DeviationLoadFailure | null
}

type LoadParams = {
  supabase: SupabaseClient
  userId: string
  isAdmin: boolean
  isSA: boolean
  clientName: 'McDonalds' | 'Planet Sports'
  clientKind: 'mcdonalds' | 'planet-sports'
  /**
   * Whether the viewer may open a McDonald's / Planet Sports inspection detail
   * page (`canOpenSoundoffInspection(roles)`: admin tier or SA). Owner decision
   * 2026-10-06: a supervisor who is not also an SA may not. The Non-Compliance page still admits
   * them, so when false the flagged inspection rows carry NO href (the table
   * renders plain text rather than a link that would 404). The flag itself never
   * leaves the server: it only decides whether each row's `href` string is set.
   */
  viewerCanOpenInspection: boolean
  /** The viewer's head client ids (getHeadClientIds()). When this client is among them an SA viewer is
   *  scoped like an elevated viewer (whole client, SA dropdown free) instead of to their own assignments.
   *  Omitted / [] = unchanged (the two report pages pass nothing). */
  headClientIds?: string[]
  saFilter?: string
  detachmentFilter?: string
  guardFilter?: string
  /** Search text (guard name / code / detachment), matched by the database. */
  search?: string
  periodStart: string
  periodEnd: string
  /** The SA home card only needs the counts: no table pages, no "All" lookup, no action histories. */
  summaryOnly?: boolean
}

/** Rows per table on a server render (the dashboard's default page size). */
const FIRST_PAGE_LIMIT = 10
const CATEGORIES: NcCategory[] = ['attendance', 'uir', 'inspection']

const emptyPages = (): Record<NcCategory, DeviationPage> => ({
  attendance: { total: 0, rows: [] },
  uir: { total: 0, rows: [] },
  inspection: { total: 0, rows: [] },
})

export async function loadNonComplianceData(p: LoadParams): Promise<NonComplianceLoadResult> {
  const search = (p.search ?? '').trim()
  // The scope (client detachments, SA options, which stores this viewer covers) is shared with the page + export actions.
  // `track` collects every read that fails so the page can say so: sources marked `fatal` feed the deviation rows
  // themselves; the rest only decorate them.
  const { detachments, saOptions, scopeDetachmentIds, clientDetachmentIds, currentSaFilter, canFilterBySa, track } =
    await resolveNonComplianceScope({
      supabase: p.supabase,
      userId: p.userId,
      isAdmin: p.isAdmin,
      isSA: p.isSA,
      clientName: p.clientName,
      headClientIds: p.headClientIds,
      saFilter: p.saFilter,
      detachmentFilter: p.detachmentFilter,
    })

  const result = (over: Partial<NonComplianceLoadResult>): NonComplianceLoadResult => ({
    summary: summaryOf(emptyNonComplianceView()),
    pages: emptyPages(),
    allStart: null,
    search,
    dutyWarnings: [],
    lateStartUncheckedStores: null,
    detachments,
    saOptions,
    isAdmin: p.isAdmin,
    canFilterBySa,
    currentSaFilter,
    scopeDetachmentIds,
    periodStart: p.periodStart,
    periodEnd: p.periodEnd,
    loadError: track.failure(),
    ...over,
  })

  // An empty scope is a normal answer for an SA with no stores — but it is also what a failed detachment/assignment
  // read looks like, so `loadError` carries the failure out rather than presenting the two identically.
  if (!scopeDetachmentIds.length) return result({})

  // THE read behind every number on the page: when it fails, everything below is empty for a reason that has nothing to do
  // with compliance, hence `fatal`. The fetch helper owns the rule that a failed load is never cached. The "All" chip's
  // start rides in the same round-trip; it is cosmetic, so its failure is non-fatal.
  const pagesArg = p.summaryOnly
    ? {}
    : Object.fromEntries(CATEGORIES.map((c) => [c, { kind: null, offset: 0, limit: FIRST_PAGE_LIMIT }]))
  const [viewRes, allStart, lateStartUncheckedStores] = await Promise.all([
    fetchNonComplianceView(p.supabase, {
      viewerId: p.userId,
      detachmentIds: scopeDetachmentIds,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      clientKind: p.clientKind,
      guardId: p.guardFilter || null,
      search,
      pages: pagesArg,
    }),
    p.summaryOnly || !clientDetachmentIds.length
      ? Promise.resolve(null)
      : fetchNonComplianceEarliest(p.supabase, { viewerId: p.userId, detachmentIds: clientDetachmentIds, clientKind: p.clientKind, track }),
    p.summaryOnly
      ? Promise.resolve(null)
      : countLateStartUncheckedStores(p.supabase, { detachmentIds: scopeDetachmentIds, periodStart: p.periodStart, periodEnd: p.periodEnd }),
  ])
  if (track.note(`deviations for ${p.clientName}`, viewRes.error, { fatal: true, logSource: 'deviations' })) {
    return result({ allStart })
  }
  const view: NonComplianceViewRaw = viewRes.view

  const ctx = { clientKind: p.clientKind, viewerCanOpenInspection: p.viewerCanOpenInspection }
  const pages = emptyPages()
  for (const c of CATEGORIES) {
    const raw = view.pages[c]
    if (raw) pages[c] = { total: raw.total, rows: raw.rows.map((r) => mapNcRow(r, ctx)) }
  }
  // 7th-day rows: the case status + link (or Queued / unavailable) in place of the old menu. The paging action does the same for page 2+.
  if (!p.summaryOnly) await attachSevenDay(CATEGORIES.flatMap((c) => pages[c].rows))

  // Action histories (notes / for-discipline / approved) are NEVER cached: one call for the visible page keys + the duty
  // warning keys, so a fresh reason shows immediately after the revalidate.
  let actionsByKey = new Map<string, DeviationActionRecord[]>()
  if (!p.summaryOnly) {
    const keys = [
      ...CATEGORIES.flatMap((c) => pages[c].rows.map((r) => r.id)),
      ...view.duty_warnings.map((w) => w.action_key),
    ]
    actionsByKey = (await fetchNonComplianceActions(p.supabase, { keys, detachmentIds: scopeDetachmentIds, track })).byKey
    for (const c of CATEGORIES) for (const r of pages[c].rows) r.actions = actionsByKey.get(r.id)
  }

  // The view returns the warnings sorted day 6 first, then guard name.
  const dutyWarnings: DutyStreakWarning[] = view.duty_warnings.map((w) => ({
    guardId: w.guard_id,
    guardName: w.guard_name,
    guardCode: w.guard_code,
    detachmentId: w.detachment_id,
    detachmentName: w.detachment_name,
    saName: w.sa_name,
    currentStreak: w.current_streak,
    latestWorkDate: w.latest_work_date,
    shift: w.shift,
    actions: actionsByKey.get(w.action_key),
  }))

  return result({ summary: summaryOf(view), pages, allStart, dutyWarnings, lateStartUncheckedStores })
}

/**
 * How many of `detachmentIds` have no SAVED window (start AND end, as buildWindow's 'explicit') on a shift that has at least one live
 * (not soft-deleted) Start sound-off in the period. v_dtr_noncompliance_incidents judges Late start only against a saved window, so these
 * stores are not checked. ONE scoped count in the database (late_start_unchecked_store_count; the period bounds are Manila days).
 * A failed read -> null (the page hides the note) rather than a wrong number.
 */
export async function countLateStartUncheckedStores(
  supabase: SupabaseClient,
  p: { detachmentIds: string[]; periodStart: string; periodEnd: string },
): Promise<number | null> {
  try {
    const { data, error } = await supabase.rpc('late_start_unchecked_store_count', {
      p_detachment_ids: p.detachmentIds, p_period_start: p.periodStart, p_period_end: p.periodEnd,
    })
    if (error) throw error
    const n = Number(data)
    return Number.isFinite(n) ? n : null
  } catch (e) {
    console.error('[noncompliance] late-start coverage read failed', { error: e })
    return null
  }
}

// PHT, like the `today` NonComplianceDashboard compares against for the
// active preset chip — a UTC day here leaves the 30d chip dark 00:00–08:00 PHT.
export function defaultPeriod(): { start: string; end: string } {
  const end = getRequestTodayPHT()
  return { start: addDaysPHT(end, -30), end }
}
