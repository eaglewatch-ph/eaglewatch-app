import type { SupabaseClient } from '@supabase/supabase-js'
import {
  authorizedGdsBreakdown,
  idofCoversStore,
  countLedgerForStore,
  staticGdsWithTemp,
  hasLiveRequirement,
  expectedShiftWindows,
  driftForShift,
  driftTipText,
  type IdofSourceLine,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { isServedOn, loadClosedPeriods } from '@/lib/detachments/served-on'
import { buildShiftBoard, unsettledGuards, type BoardRow, type BoardStore, type ElsewhereRow, type ShiftStatus, type ShiftView, type Unchecked } from '@/lib/soundoff/shift-board'
import { loadSoundoffWindowRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { addDaysPHT, isNoonPhtAnchor, phtDateOf } from '@/lib/datetime/pht'
import { cardDuties, countCoverage, type Viewing } from './shift-coverage'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadStoreGroups, emptySnapshot } from '@/lib/store-groups/snapshot'
import { groupForManpower } from '@/lib/store-groups/grouping'
import { saLabelFor } from '@/lib/store-groups/sa-label'
import type { GroupRef, MoveTarget, StoreGroupSnapshot } from '@/lib/store-groups/types'
import { loadReusedPhotoSoundoffIds } from '@/lib/soundoff/photo-reuse'

export type SoundoffSnapshot = {
  time: string
  guardName: string
  guardId: string
  id: string
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  hoursRendered: number | null
  photoUrl: string | null
  photoSource: 'camera' | 'picker' | null
  photoLostAt?: string | null
  photoLostReason?: string | null
  /** Set only by the DMC summary path. The sound-off pages leave it unset and stream the ids as `reusedPhotoIds`
   *  instead, so the grid never waits on the reuse check (the badge shows only inside the opened card). */
  photoReused?: boolean
  /** Filed by staff for the guard (the marker, or the noon date stamp of rows older than it). */
  byStaff?: boolean
  latitude: number | null
  longitude: number | null
  updatedAt: string | null
  submittedById: string
  submittedByName: string | null
  lastEditedById: string | null
  lastEditedByName: string | null
  editReasonCode: string | null
  editReasonDetail: string | null
  prior: { type: 'start' | 'end' | 'day_off' | null; shift: 'DS' | 'NS' | null; hoursRendered: number | null } | null
  // Only what the grid and the opened card read: extension_hours / shortage_hours and the scheduled / actual-out ISO
  // strings are never shown here, so they are not sent to the browser.
  extensionDetail: { prescribed: number; actual: number; minutesPastEnd?: number | null } | null
  undertimeDetail: { prescribed: number; actual: number } | null
} | null

export type { ShiftStatus, ShiftView }

export type RequiredBreakdown = {
  total: number
  base: number
  temp: number
  actual: number
  staticCount: number
  drift: boolean
  sourceLines: IdofSourceLine[]
}

/** A name on the phone card; startTime null = not known (no Start, or staff filed it at the noon date stamp). */
export type OnDutyGuard = { name: string; startTime: string | null; shift: string }

export type DetachmentStatus = {
  id: string; name: string
  dsCount: number; nsCount: number
  dsHrsLabel: string; nsHrsLabel: string
  // "7AM-7PM" / "7PM-7AM" — start derived from shift_cutoff_time (or 7AM
  // default per spec); end derived from cutoff + IDOF hours_per_day.
  dsTimeRange: string; nsTimeRange: string
  // Raw HH:MM(:SS) values from detachments.duty_*_start/end. Null when
  // the detachment hasn't had explicit duty hours set yet (display falls
  // back to derived range above). Used to pre-fill the inline editor.
  dsStart: string | null; dsEnd: string | null
  nsStart: string | null; nsEnd: string | null
  // hours per day from the active IDOF row for that shift; 12 if no IDOF.
  dsHoursPerDay: number; nsHoursPerDay: number
  // Duty-window ↔ IDOF drift tooltip per shift; null when the explicit window
  // agrees with the signed IDOF (or there's nothing comparable). Drives the
  // passive yellow hint on the Sound-off duty-window chip (matches the Manpower cell).
  dsDriftTip: string | null
  nsDriftTip: string | null
  /** The signed guard order's hours per shift (distinct rates); empty when there is none. */
  dsOrderRates: number[]
  nsOrderRates: number[]
  onDutyGuards: OnDutyGuard[]
  dayOffGuards: string[]
  // One entry per guard who filed a sound-off of that (shift, type) today.
  // Empty array = no submissions yet. Cells render every entry so stores
  // with multiple guards no longer truncate to the latest submission.
  dsStartList: NonNullable<SoundoffSnapshot>[]
  dsEndList:   NonNullable<SoundoffSnapshot>[]
  nsStartList: NonNullable<SoundoffSnapshot>[]
  nsEndList:   NonNullable<SoundoffSnapshot>[]
  /** Last night's Starts and Ends (today's page), and the day-off rows behind `dayOffGuards`: what a name opens. */
  lnStartList: NonNullable<SoundoffSnapshot>[]
  lnEndList:   NonNullable<SoundoffSnapshot>[]
  dayOffList:  NonNullable<SoundoffSnapshot>[]
  dsStatus: ShiftStatus
  nsStatus: ShiftStatus
  dsShift: ShiftView
  nsShift: ShiftView
  /** The night that began yesterday; set only when today is viewed. */
  lastNight: ShiftView | null
  dsUirCount: number
  nsUirCount: number
  /** The reporter (guard id) of each report filed at this store in a shift's window; LAST = the night before the viewed date. */
  uirBy?: { DS: (string | null)[]; NS: (string | null)[]; LAST: (string | null)[] }
  dsRequired: RequiredBreakdown
  nsRequired: RequiredBreakdown
}

/** group null = Ungrouped; then `firstId` = the store that leads this SA's Ungrouped list on Manpower (absent = not known). */
export type GroupSection = { group: GroupRef | null; detachments: DetachmentStatus[]; firstId?: string }
export type SASection = { saKey: string; saName: string; groups: GroupSection[]; targets: MoveTarget[] }

export type SAGroup = {
  /** The canonical SA key (SQL `store_group_sa_key`) — the same value the grid's SASection carries. Unique per panel
   *  group, so it is the React key. */
  saKey: string
  saName: string
  guards: {
    /** The employee, the store and the day-off row: what the guard box opens on. */
    guardId?: string
    detachmentId?: string
    dayOffId?: string
    guardName: string
    detachmentName: string
    submittedAt: string
    lastStart: { time: string; branchName: string } | null
    lastEnd:   { time: string; branchName: string } | null
  }[]
}

export type Stats = { totalStores: number; fullCount: number; partialCount: number; noneCount: number; idleCount: number }

// A sound-off that was filed today at a detachment the grid does NOT render.
// Two reasons a detachment is hidden from the grid: it's `terminated`, or it's
// active but has no IDOF row encoded (`no_idof`). Either way the sound-off
// would otherwise vanish silently — these are surfaced in the Unmatched
// sound-offs alert so the data isn't lost.
export type UnmatchedReason = 'terminated' | 'no_idof'
/** An ACTIVE store the grid hides because it carries no live authorized
 *  headcount: `no_idof` = no guard order and no saved count (typical of a store
 *  opened from the app before set-up finished), `idof_zero` = rows exist but net
 *  to zero (a reduction filed as a `decrease` on top of an end-dated row). */
export type HiddenActiveStore = { id: string; name: string; reason: 'no_idof' | 'idof_zero' }
export type UnmatchedSoundoff = {
  id: string
  guardName: string
  detachmentName: string
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  time: string // submitted_at ISO
  reason: UnmatchedReason
}

export interface SoundoffPageData {
  saSections: SASection[]
  saGroups: SAGroup[]
  dayOffTotal: number
  today: string
  dateValue: string
  stats: Stats
  viewing: Viewing
  /** The request's instant, and the next moment a status changes by time alone. */
  nowMs: number
  nextChangeAt: number | null
  /** The client row's id; null when the client row is missing (bare local DB). */
  clientId: string | null
  /** True when load_store_groups failed: everything renders Ungrouped and the page must be read-only. */
  groupsUnavailable: boolean
  // Sound-offs filed today at detachments the grid doesn't render (terminated
  // or missing IDOF). Empty when every sound-off maps to a visible store.
  unmatchedSoundoffs: UnmatchedSoundoff[]
  // ACTIVE stores hidden purely because they carry no live authorized IDOF.
  // Drives the "N active stores not shown" notice, which NAMES each store so a
  // freshly-opened site can't sit invisible for weeks (McDo Moncada, 2026-09:
  // guards filed daily for a fortnight while the board showed only a count).
  hiddenActiveNoIdof: HiddenActiveStore[]
  /** Sound-off ids whose photo also sits on another sound-off of the same guard ("Reused photo" badge). A PROMISE on
   *  purpose: the badge renders only inside the opened card, so the page streams it instead of holding the grid for
   *  it. Never rejects (a failed read resolves to []); always [] when includeGroups is false (stats-only callers). */
  reusedPhotoIds: Promise<string[]>
}

export interface BuildSoundoffPageDataArgs {
  supabase: SupabaseClient
  clientName: string
  userId: string
  /** The ADMIN TIER only (isAdminRole): the sole viewers who read every site's rows. A supervisor is NOT admin here. */
  isAdmin: boolean
  isSA: boolean
  dateStr: string
  /** Default true. Stats-only callers (the SA home Stores board) pass false: no load_store_groups
   *  round trip, and saSections comes back empty. */
  includeGroups?: boolean
  /** Head SA "My stores" view: intersect the client's detachment list with these ids (the viewer's OWN
   *  assignments). null/omitted = no restriction; an empty list matches no store. */
  restrictToDetachmentIds?: string[] | null
  /** The viewer's head client ids (getHeadClientIds()). When this client's id is among them the ordinary
   *  SA own-assignment scope is not applied, so the default "All <client>" view lists every store of the
   *  client (spec §5.3). Head status is decided HERE, from the resolved client id: a head of some OTHER
   *  client gets no lift. Omitted / [] = unchanged behaviour. */
  headClientIds?: string[]
}

// Starts a read now and marks it handled, so a rejection that arrives while an earlier await is still pending is not
// reported as unhandled; the rejection itself still reaches whoever awaits the returned promise.
function early<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {})
  return p
}

// Derives the full data payload feeding DutyMonitorClient on the per-client
// soundoff pages (McDonald's, Planet Sports). The two surfaces only differ in
// the client name they filter against and the tab bar they render — every
// other piece of data assembly is identical.
export async function buildSoundoffPageData(
  args: BuildSoundoffPageDataArgs,
): Promise<SoundoffPageData> {
  const { clientName, userId, isAdmin, isSA, dateStr } = args
  const includeGroups = args.includeGroups ?? true
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = args.supabase as any
  // Bound the day in PHT (UTC+8) so sound-offs filed in the early-morning
  // PHT window (00:00–07:59) — typical day-shift starts — show up on the
  // expected calendar date instead of the previous one. The rest of the
  // codebase still uses the older UTC-bound pattern; revisit if those pages
  // surface the same off-by-eight-hours symptom.
  const dateStart = `${dateStr}T00:00:00+08:00`
  // Sound-offs are read from the day before (last night) to the end of the day after (a night's End), end exclusive.
  const prevDate = addDaysPHT(dateStr, -1)
  const windowStart = `${prevDate}T00:00:00+08:00`
  const windowEnd = `${addDaysPHT(dateStr, 2)}T00:00:00+08:00`
  const nowMs = getRequestNow()

  // Resolve the client first: the SA scope below depends on whether the viewer heads THIS client.
  const { data: clientRow, error: clientErr } = await supabase
    .from('clients').select('id').eq('name', clientName).single()
  const clientId = (clientRow as { id: string } | null)?.id
  const headOfThisClient = !!clientId && (args.headClientIds ?? []).includes(clientId)

  // The store-groups snapshot only needs the client id, so it starts now and overlaps every read below instead of
  // waiting behind them. A loader failure must not take the page down: log it and fall back to an empty snapshot
  // (everything Ungrouped) and flag it so the page hides the edit controls.
  const groupsRead: Promise<{ snapshot: StoreGroupSnapshot; failed: boolean }> | null = clientId && includeGroups
    ? early(loadStoreGroups(supabase, clientId).then(
        (snapshot) => ({ snapshot, failed: false }),
        (e: unknown) => {
          console.error('[soundoff] load_store_groups failed; showing ungrouped, read-only', e)
          return { snapshot: emptySnapshot(), failed: true }
        },
      ))
    : null

  // Own-stores scope for everyone who is not in the admin tier and not a head SA of THIS client. Row-scoped RLS
  // (guard_soundoffs / guard_uirs) returns such a viewer only the rows filed at their own sites, so listing the whole
  // client would draw every other store with a false "no sound-off". `isAdmin` is therefore the ADMIN TIER only
  // (the pages must not fold 'supervisor' into it).
  //   * an SA: their own 'Security Assistant' assignments, matched by user_id OR linked_user_ids (a second login).
  //   * a supervisor with no SA role: their own detachment_supervisors stores, every position (as resolveDmcScope).
  // No employee row (or an unreadable lookup) is an EMPTY scope, never an unfiltered one: null means "no restriction".
  let assignedDetachmentIds: string[] | null = null
  if (!isAdmin && !headOfThisClient) {
    assignedDetachmentIds = []
    // employeeForUser: primary login wins, a lone alias is used, an ambiguous alias is no employee (empty scope).
    const { row: emp, error: empErr } = await employeeForUser<{ id: string }>(supabase, userId, 'id', isSA ? { types: ['sa'] } : {})
    if (empErr) console.error('[soundoff] viewer employee lookup failed; showing no stores', { error: empErr })
    const currentEmployeeId = emp?.id ?? null
    if (currentEmployeeId) {
      let assignmentQuery = supabase
        .from('detachment_supervisors')
        .select('detachment_id')
        .eq('employee_id', currentEmployeeId)
      if (isSA) assignmentQuery = assignmentQuery.eq('position', 'Security Assistant')
      const { data: assignments, error: assignErr } = await assignmentQuery
      if (assignErr) console.error('[soundoff] viewer assignments read failed; showing no stores', assignErr)
      assignedDetachmentIds = assignErr ? [] : ((assignments ?? []) as Array<{ detachment_id: string }>).map((a) => a.detachment_id)
    }
  }

  // Pull the client's detachments (intersected with SA scope).
  // A failed client lookup would silently render everything ungrouped and read-only with no
  // explanation: flag it so the page shows the "group data unavailable" notice.
  let groupsUnavailable = false
  if ((clientErr || !clientId) && includeGroups) {
    console.error('[soundoff] client lookup failed or found no client; showing nothing, read-only', clientErr ?? clientName)
    groupsUnavailable = true
  }

  // This page is always client-scoped. With no client id the detachments query would carry no
  // client filter and list EVERY client's detachments (and, for an SA, the .in() alone would be the
  // only scope), so the query is not run: an unresolved client means an empty page plus the
  // "group data unavailable" notice, never another client's stores.
  let detachmentsData: unknown[] | null = []
  if (clientId) {
    let detQuery = supabase
      .from('detachments')
      .select('id, name, city, area, store_group, status, end_date, start_date, ds_count, ns_count, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
      .order('store_group', { ascending: true, nullsFirst: false })
      .order('name', { ascending: true })
      .eq('client_id', clientId)
    // wide-scope-ok: the SA's own stores (own assignments, <= ~30); empty matches no store
    if (assignedDetachmentIds) detQuery = detQuery.in('id', assignedDetachmentIds.length ? assignedDetachmentIds : ['00000000-0000-0000-0000-000000000000'])
    if (args.restrictToDetachmentIds) {
      // wide-scope-ok: the SA's own stores (own assignments, <= ~30)
      detQuery = detQuery.in('id', args.restrictToDetachmentIds.length ? args.restrictToDetachmentIds : ['00000000-0000-0000-0000-000000000000'])
    }
    detachmentsData = (await detQuery).data
  }

  type DetRow = {
    id: string; name: string; city: string; area: string | null; store_group: number | null
    status: string | null
    end_date: string | null
    start_date: string | null
    ds_count: number; ns_count: number
    duty_ds_start: string | null; duty_ds_end: string | null
    duty_ns_start: string | null; duty_ns_end: string | null
    shift_cutoff_time: string | null
  }
  let detachments: DetRow[] = (detachmentsData ?? []) as DetRow[]
  const allDetachmentIds = detachments.map((d) => d.id)

  // Phase 3 — every fetch that only needs detachment IDs / dateStr / clientId
  // runs in parallel, and each read that depends on one of them starts the moment
  // that one resolves (not after the slowest of the batch).
  //
  // This loader backs BOTH client sound-off pages, so `allDetachmentIds` is a
  // whole client's detachment list — 223 for McDonald's, 82 for Planet Sports.
  // Inlined into one `.in()` that is ~8KB of UUIDs, past the point where Vercel
  // truncates the query string and PostgREST answers on a partial id list with
  // no error. `selectAllInChunks` batches the filter at 50 and pages each batch.
  // (It also replaces the old zero-UUID sentinel: an empty id list short-circuits
  // to `[]` without a round-trip, which is the same result the sentinel forced.)
  type SORow = {
    id: string; guard_id: string; detachment_id: string; type: string; shift: string
    hours_rendered: number | null
    photo_url: string | null; photo_source: 'camera' | 'picker' | null; photo_lost_at?: string | null; photo_lost_reason?: string | null; latitude: number | null; longitude: number | null
    submitted_at: string; updated_at: string | null
    submitted_by: string
    filed_on_behalf?: boolean | null
    last_edited_by: string | null
    edit_reason_code: string | null; edit_reason_detail: string | null
    employees: { full_name: string } | null
  }
  type AuditRow = { soundoff_id: string; type: string | null; shift: string | null; hours_rendered: number | null; audited_at: string }
  type ExtRow   = { soundoff_id: string; prescribed_hours: number; actual_hours: number; extension_hours: number }
  type UndRow   = { soundoff_id: string; prescribed_hours: number; actual_hours: number; shortage_hours: number }
  type SAAssignment = { detachment_id: string; employee_id: string }

  // Advisory side reads (prior edit, extension, undertime, names) degrade to "nothing found" on failure, as they always
  // have: the grid still draws. Chunked reads throw on a failed chunk, so the degrade is made explicit here.
  const advisory = <T>(read: Promise<T[]>): Promise<T[]> =>
    read.catch((e: unknown) => {
      console.error('[soundoff] side read failed; continuing without it', e)
      return [] as T[]
    })

  // The rows a card can be opened on: the viewed date's, and the night before's night shift (last night).
  const onACard = (r: SORow) => {
    const at = Date.parse(r.submitted_at)
    return at >= Date.parse(dateStart) || (r.shift === 'NS' && at >= Date.parse(windowStart))
  }
  // A side read keyed on the sound-offs: starts when they resolve; a failure of the side read alone degrades (see advisory).
  const afterSoundoffs = <T>(read: (rows: SORow[]) => Promise<T[]>): Promise<T[]> =>
    early(rowsRead.then(({ rows }) => advisory(read(rows.filter(onACard)))))

  // Only terminated stores whose last day is on or after the date can qualify as served, so only those read their closures.
  const closuresRead = early(loadClosedPeriods(
    supabase,
    detachments.filter((d) => d.status === 'terminated' && d.end_date && d.end_date >= prevDate).map((d) => d.id),
  ))
  const idofsRead = early(selectAllInChunks<unknown>(allDetachmentIds, (chunk) =>
    supabase.from('idof_entries')
      .select('*')
      .in('detachment_id', chunk)))
  const SO_COLUMNS = 'id, guard_id, detachment_id, type, shift, hours_rendered, photo_url, photo_source, photo_lost_at, photo_lost_reason, latitude, longitude, submitted_at, updated_at, submitted_by, filed_on_behalf, last_edited_by, edit_reason_code, edit_reason_detail, employees!guard_id(full_name)'
  const soundoffsRead = early(selectAllInChunks<SORow>(allDetachmentIds, (chunk) =>
    supabase
      .from('guard_soundoffs')
      .select(SO_COLUMNS)
      .in('detachment_id', chunk)
      .is('deleted_at', null)
      .gte('submitted_at', windowStart)
      .lt('submitted_at', windowEnd)
      .order('submitted_at', { ascending: true })
      .order('id', { ascending: true })))

  const toBoardRow = (r: SORow): BoardRow => ({
    id: r.id,
    guardId: r.guard_id,
    guardName: r.employees?.full_name ?? 'Unknown',
    storeId: r.detachment_id,
    type: r.type === 'end' || r.type === 'day_off' ? r.type : 'start',
    shift: r.shift === 'DS' || r.shift === 'NS' ? r.shift : null,
    submittedAt: r.submitted_at,
    hoursRendered: r.hours_rendered === null || r.hours_rendered === undefined ? null : Number(r.hours_rendered),
    filedOnBehalf: !!r.filed_on_behalf,
  })
  const hoursOf = (start: string | null, end: string | null) => (start && end ? { start, end } : null)
  const storeHours = (d: DetRow): BoardStore['hours'] =>
    ({ DS: hoursOf(d.duty_ds_start, d.duty_ds_end), NS: hoursOf(d.duty_ns_start, d.duty_ns_end) })

  // What the read window cannot settle: an End whose Start is older than it, and a Start whose End is later. Read with the
  // viewer's own client; a failed read is reported as unchecked, never as a missing Start or End.
  async function settle(rows: SORow[]): Promise<{ rows: SORow[]; unchecked: Unchecked }> {
    const unsettled = unsettledGuards({
      date: dateStr, nowMs, rows: rows.map(toBoardRow),
      stores: detachments.map((d) => ({
        id: d.id, hours: storeHours(d), required: { DS: 0, NS: 0 }, prevRequired: { DS: 0, NS: 0 }, served: true, prevServed: true,
      })),
    })
    const pairRows = () => supabase.from('guard_soundoffs').select(SO_COLUMNS).in('type', ['start', 'end']).is('deleted_at', null)
    // One row of one guard: the latest of a type before the window, or the first Start or End after it.
    const oneOf = async (query: PromiseLike<{ data: SORow[] | null; error: unknown }>): Promise<SORow[]> => {
      const { data, error } = await query
      if (error || !data) throw new Error('sound-off side read failed')
      return data.slice(0, 1)
    }
    const perGuard = async (ids: string[], read: (id: string) => Promise<SORow[]>): Promise<SORow[]> => {
      const out: SORow[] = []
      for (let i = 0; i < ids.length; i += 10) out.push(...(await Promise.all(ids.slice(i, i + 10).map(read))).flat())
      return out
    }
    const failed = (ids: string[]) => (e: unknown) => {
      console.error('[soundoff] could not check sound-offs outside the read window', e)
      return { rows: [] as SORow[], unchecked: new Set(ids) }
    }

    const before = async () => {
      // Nearly every one is in the last few days, read in one go; a guard with nothing there is looked up alone.
      const recent = await selectAllInChunks<SORow>(unsettled.unmatchedEnd, (chunk) =>
        pairRows()
          .in('guard_id', chunk)
          .gte('submitted_at', `${addDaysPHT(dateStr, -4)}T00:00:00+08:00`)
          .lt('submitted_at', windowStart)
          .order('submitted_at', { ascending: true })
          .order('id', { ascending: true }))
      const found = new Set(recent.map((r) => r.guard_id))
      const older = await perGuard(unsettled.unmatchedEnd.filter((id) => !found.has(id)), async (id) =>
        (await Promise.all(['start', 'end'].map((type) => oneOf(pairRows()
          .eq('guard_id', id).eq('type', type).lt('submitted_at', windowStart)
          .order('submitted_at', { ascending: false }).order('id', { ascending: false }).limit(1))))).flat())
      return { rows: [...recent, ...older], unchecked: new Set<string>() }
    }
    // Nothing can have been filed after a window that has not ended.
    const openStart = Date.parse(windowEnd) <= nowMs ? unsettled.openStart : []
    const after = async () => ({
      rows: await perGuard(openStart, (id) => oneOf(pairRows()
        .eq('guard_id', id).gte('submitted_at', windowEnd)
        .order('submitted_at', { ascending: true }).order('id', { ascending: true }).limit(1))),
      unchecked: new Set<string>(),
    })

    const [b, a] = await Promise.all([before().catch(failed(unsettled.unmatchedEnd)), after().catch(failed(openStart))])
    const byId = new Map([...b.rows, ...rows, ...a.rows].map((r) => [r.id, r]))
    return { rows: [...byId.values()], unchecked: { ends: b.unchecked, starts: a.unchecked } }
  }
  const rowsRead = early(soundoffsRead.then(settle))
  // The same guards' Starts and Ends at stores outside this list, inside the read window: without them an End here that
  // closes a Start at another store reads "Start missing", and a Start closed there reads "No End". Guard ids come only
  // from the row-secured sound-offs above, and these rows only pair (see load-soundoff-anchor-rows.ts). Runs beside settle.
  const outsideRead = early(soundoffsRead.then(async (rows) => {
    const guardIds = [...new Set(rows.map((r) => r.guard_id))]
    try {
      const everywhere = await loadSoundoffWindowRows(guardIds, { fromTs: windowStart, toTs: windowEnd })
      // A row the first read did not return is not proof of another store: it may have been filed here since. Those ids
      // are read again with the viewer's own client; one at a store in this list is left to the next load, with its details.
      // Its guard's other new rows cannot be paired without it, so that guard reads unchecked until then.
      const firstRead = new Set(rows.map((r) => r.id))
      const missing = everywhere.filter((r) => r.type !== 'day_off' && !firstRead.has(r.id)).map((r) => r.id)
      const again = await selectAllInChunks<{ id: string; detachment_id: string }>(missing, (chunk) =>
        supabase.from('guard_soundoffs').select('id, detachment_id').in('id', chunk))
      const listed = new Set(allDetachmentIds)
      const filedHere = new Set(again.filter((r) => listed.has(r.detachment_id)).map((r) => r.id))
      const dropped = new Set(everywhere.filter((r) => filedHere.has(r.id)).map((r) => r.guard_id))
      const mixed = new Set(everywhere.filter((r) => dropped.has(r.guard_id) && r.type !== 'day_off' && !firstRead.has(r.id) && !filedHere.has(r.id)).map((r) => r.guard_id))
      return { rows: everywhere.filter((r) => !filedHere.has(r.id) && !mixed.has(r.guard_id)), unchecked: [...mixed] }
    } catch (e) {
      console.error('[soundoff] could not check sound-offs at other stores', e)
      return { rows: [], unchecked: guardIds }
    }
  }))
  const uirsRead = early(selectAllInChunks<unknown>(allDetachmentIds, (chunk) =>
    supabase
      .from('guard_uirs')
      .select('id, guard_id, detachment_id, incident_date')
      .in('detachment_id', chunk)
      .gte('incident_date', windowStart)
      .lt('incident_date', windowEnd)
      .is('deleted_at', null)))
  const saAssignmentsRead = early(selectAllInChunks<unknown>(allDetachmentIds, (chunk) =>
    supabase
      .from('detachment_supervisors')
      .select('detachment_id, employee_id')
      .eq('position', 'Security Assistant')
      .in('detachment_id', chunk)))

  // Reads keyed on the sound-offs start the moment the sound-off read resolves. Each id list can reach ~270 (editors
  // ~150), so all of them are chunked at 50 like the detachment reads above; every id-keyed table has an `id` PK, which
  // is the unique paging tiebreak.
  const auditRead = afterSoundoffs((rows) =>
    selectAllInChunks<AuditRow>(rows.map((s) => s.id), (chunk) =>
      supabase
        .from('guard_soundoff_audit')
        .select('soundoff_id, type, shift, hours_rendered, audited_at')
        .in('soundoff_id', chunk)
        .order('audited_at', { ascending: false })))
  const extRead = afterSoundoffs((rows) =>
    selectAllInChunks<ExtRow>(rows.map((s) => s.id), (chunk) =>
      supabase
        .from('duty_extensions')
        .select('soundoff_id, prescribed_hours, actual_hours, extension_hours')
        .in('soundoff_id', chunk)))
  const undRead = afterSoundoffs((rows) =>
    selectAllInChunks<UndRow>(rows.map((s) => s.id), (chunk) =>
      supabase
        .from('undertime_reports')
        .select('soundoff_id, prescribed_hours, actual_hours, shortage_hours')
        .in('soundoff_id', chunk)))
  const editorsRead = afterSoundoffs((rows) => {
    const editorIds = Array.from(new Set([
      ...rows.map((s) => s.last_edited_by).filter((x): x is string => !!x),
      ...rows.map((s) => s.submitted_by).filter((x): x is string => !!x),
    ]))
    return selectAllInChunks<{ user_id: string; full_name: string | null }>(editorIds, (chunk) =>
      supabase
        .from('employees')
        .select('user_id, full_name')
        .in('user_id', chunk))
  })
  // SA-name lookup needs only the assigned employee_ids, so it starts when the assignments resolve.
  const saEmployeesRead = early(saAssignmentsRead.then((rows) => advisory(
    selectAllInChunks<{ id: string; full_name: string | null }>(
      [...new Set((rows as SAAssignment[]).map((a) => a.employee_id))],
      (chunk) => supabase.from('employees').select('id, full_name').in('id', chunk)))))
  // "Reused photo" badge (see lib/soundoff/photo-reuse.ts): shown only inside the opened card, so it is NOT awaited here;
  // the page streams it to the card. A failed read resolves to [] and never rejects. Stats-only callers (includeGroups
  // false) draw no card, so they never start it.
  const reusedPhotoIds: Promise<string[]> = includeGroups
    ? early(rowsRead
        .then(({ rows }) => loadReusedPhotoSoundoffIds(supabase, rows.filter(onACard)))
        .then((ids) => [...ids])
        .catch((e: unknown) => {
          console.error('[soundoff] photo reuse check failed; showing no reused-photo badges', e)
          return [] as string[]
        }))
    : Promise.resolve([])

  const [allIdofsData, { rows: soundoffsData, unchecked }, uirsData, saAssignmentsData, closures, outside] = await Promise.all([
    idofsRead, rowsRead, uirsRead, saAssignmentsRead, closuresRead, outsideRead,
  ])

  const allIdofs: IdofEntry[] = (allIdofsData ?? []) as unknown as IdofEntry[]
  const idofsByBranch = new Map<string, IdofEntry[]>()
  for (const e of allIdofs) {
    if (!idofsByBranch.has(e.detachment_id)) idofsByBranch.set(e.detachment_id, [])
    idofsByBranch.get(e.detachment_id)!.push(e)
  }

  // A store has a "live requirement" when its count ledger nets to a positive
  // headcount on some day of the selected week — NOT merely when an IDOF row
  // exists. An IDOF reduction is filed as a new `decrease` row (not a delete),
  // so a fully-reduced store still carries rows but nets to zero; row-existence
  // would keep it on the grid forever. The count ledger adds the saved-count stand-in for an
  // active store no permanent IDOF covers (CLAUDE.md invariant #3), so such a store stays on
  // the grid every week. Mirrors the manpower tab. (a) the IDOF read has no date filter.
  const detById = new Map(detachments.map((d) => [d.id, d]))
  const hasLive = (id: string) => {
    const rows = idofsByBranch.get(id) ?? []
    const d = detById.get(id)
    const ledger = d ? countLedgerForStore(rows, { id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status ?? '', start_date: d.start_date }, idofCoversStore(rows)) : rows
    return hasLiveRequirement(ledger, dateStr)
  }

  // Snapshot name + status for EVERY client detachment (incl. terminated /
  // no-IDOF) before we narrow `detachments` to the rendered grid below —
  // needed to label unmatched sound-offs filed at hidden stores.
  const activeStatusSet = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
  const isActiveStatus = (s: string | null) => !!s && activeStatusSet.has(s)
  const detMetaById = new Map<string, { name: string; status: string | null }>()
  for (const d of detachments) detMetaById.set(d.id, { name: d.name, status: d.status })

  // "Served on the viewed date": active stores always; an auto-closed store up to its last day (and outside any closed period of a
  // reopened store). A past date therefore still draws a store that has since closed. Only terminated stores whose last day is on or
  // after the date can qualify, so only those read their closures.
  const servedIds = new Set(
    detachments.filter((d) => isServedOn({ id: d.id, status: d.status ?? '', end_date: d.end_date }, dateStr, closures)).map((d) => d.id),
  )
  const isServedHere = (id: string) => servedIds.has(id)

  const allSoundoffs: SORow[] = soundoffsData
  // The unmatched notice and the day-off panel keep to the viewed date.
  const dayRows = allSoundoffs.filter((r) => phtDateOf(r.submitted_at) === dateStr)

  const requiredOn = (d: DetRow, date: string) => {
    const detIdofs = idofsByBranch.get(d.id) ?? []
    const dsBreak = authorizedGdsBreakdown(detIdofs, date, 'day')
    const nsBreak = authorizedGdsBreakdown(detIdofs, date, 'night')
    // Temporary term: the SIGNED change IDOF temporary lines make that day
    // (dsBreak/nsBreak.temporary — augmentation +, temporary reduction −), so
    // base + temporary is the effective requirement (owner decision
    // 2026-09-24). Replaced the retired manual per-date augmentation overlay.
    // Source is decided per STORE, not per shift (CLAUDE.md invariant #3; shared with DAR via `idofCoversStore`): once the
    // store carries a PERMANENT IDOF row the IDOF ledger is the source for BOTH shifts, so an NS-only IDOF store reads DS 0
    // (not its stale static ds_count). A store with no permanent IDOF row (none, or only temporary augmentation / reduction
    // rows) uses the saved ds_count / ns_count with the live temporary delta added on top (staticGdsWithTemp, clamped at 0).
    // The test is deliberately DATE-AGNOSTIC (any permanent row with a day count in either shift): a store whose IDOF
    // ended mid-week, or has not started yet, stays on the grid, and on the days it is not live it must read 0 from the ledger,
    // not resurrect stale static counts (which would demand a guard and show a false "No Start").
    // The per-shift counts still come from the canonical per-day count columns via authorizedGdsBreakdown, not the legacy
    // `shift` label: the IDOF form labels a dual-shift line 'day', so an NS requirement carried on it must still count as NS.
    // The saved counts apply only from the store's start_date (NULL = always; #2386), as in countLedgerForStore.
    const idofCovers = idofCoversStore(detIdofs)
    const savedLive = !d.start_date || date >= d.start_date
    const savedDs = savedLive ? d.ds_count : 0
    const savedNs = savedLive ? d.ns_count : 0
    return {
      idofCovers, dsBreak, nsBreak,
      dsBase: idofCovers ? dsBreak.permanent : (savedDs ?? 0),
      nsBase: idofCovers ? nsBreak.permanent : (savedNs ?? 0),
      DS: idofCovers ? Math.max(0, dsBreak.permanent + dsBreak.temporary) : staticGdsWithTemp(savedDs, detIdofs, date, 'day'),
      NS: idofCovers ? Math.max(0, nsBreak.permanent + nsBreak.temporary) : staticGdsWithTemp(savedNs, detIdofs, date, 'night'),
    }
  }

  // Outside = not among the rows the viewer reads (outsideRead has already dropped this list's own rows filed since the
  // first read). The read's upper bound is inclusive, the page's window is not; a row stamped after this request began
  // waits for the next load.
  const shown = new Set(allSoundoffs.map((r) => r.id))
  const elsewhere: ElsewhereRow[] = outside.rows.flatMap((r) => {
    const at = Date.parse(r.submitted_at)
    return r.type !== 'day_off' && !shown.has(r.id) && at < Date.parse(windowEnd) && at <= nowMs
      ? [{ id: r.id, guardId: r.guard_id, type: r.type === 'end' ? 'end' as const : 'start' as const, submittedAt: r.submitted_at }]
      : []
  })

  const board = buildShiftBoard({
    date: dateStr, nowMs, rows: allSoundoffs.map(toBoardRow), elsewhere,
    // A failed read of the other stores leaves those guards unjudged: never a false "missing".
    unchecked: { ends: new Set([...unchecked.ends, ...outside.unchecked]), starts: new Set([...unchecked.starts, ...outside.unchecked]) },
    stores: detachments.map((d) => {
      const now = requiredOn(d, dateStr)
      const before = requiredOn(d, prevDate)
      return {
        id: d.id, hours: storeHours(d),
        required: { DS: now.DS, NS: now.NS }, prevRequired: { DS: before.DS, NS: before.NS },
        served: isServedHere(d.id),
        prevServed: isServedOn({ id: d.id, status: d.status ?? '', end_date: d.end_date }, prevDate, closures),
      }
    }),
  })
  // A store is also drawn while last night there is running or needs action, even if it has closed since.
  const lastNightOpen = (id: string) => {
    const night = board.stores.get(id)?.lastNight
    return !!night && night.status !== 'na' && (night.running || night.needsAction)
  }
  const drawnHere = (id: string) => (isServedHere(id) && hasLive(id)) || lastNightOpen(id)

  // Active stores hidden because they carry no live authorized requirement —
  // either no IDOF at all, or an IDOF fully reduced to zero. Drives the
  // "N active stores not shown" notice (named, with the reason).
  const hiddenActiveNoIdof: HiddenActiveStore[] = detachments
    .filter((d) => isActiveStatus(d.status) && !hasLive(d.id) && !lastNightOpen(d.id))
    .map((d) => ({
      id: d.id,
      name: d.name,
      reason: idofsByBranch.has(d.id) ? ('idof_zero' as const) : ('no_idof' as const),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))

  // The grid renders only detachments served on the viewed date with a live (net-positive)
  // authorized requirement. Stores closed before the date — and stores whose IDOF has been
  // reduced to zero — are dropped. Sound-offs are still fetched across ALL
  // client detachments above, so any filed at a now-hidden store are caught by
  // the Unmatched sound-offs block below.
  detachments = detachments.filter((d) => drawnHere(d.id))

  // Unmatched sound-offs: filed today at a detachment the grid doesn't render.
  // `detachments` is now the rendered set (served on the date + has-IDOF), so anything else
  // is hidden — closed before the date, or served-but-no-IDOF.
  const renderedDetIds = new Set(detachments.map((d) => d.id))
  const unmatchedSoundoffs: UnmatchedSoundoff[] = []
  for (const so of dayRows) {
    if (renderedDetIds.has(so.detachment_id)) continue
    const meta = detMetaById.get(so.detachment_id)
    const reason: UnmatchedReason = meta && isServedHere(so.detachment_id) ? 'no_idof' : 'terminated'
    unmatchedSoundoffs.push({
      id: so.id,
      guardName: so.employees?.full_name ?? 'Unknown',
      detachmentName: meta?.name ?? so.detachment_id,
      type: (so.type === 'start' || so.type === 'end' || so.type === 'day_off') ? so.type : 'start',
      shift: (so.shift === 'DS' || so.shift === 'NS') ? so.shift : null,
      time: so.submitted_at,
      reason,
    })
  }
  unmatchedSoundoffs.sort(
    (a, b) => a.detachmentName.localeCompare(b.detachmentName) || a.time.localeCompare(b.time),
  )

  // Phase 4 — the lookups keyed on the sound-offs / SA assignments were started above and are already in flight.
  const priorBySoId = new Map<string, AuditRow>()
  const extBySoId   = new Map<string, ExtRow>()
  const undBySoId   = new Map<string, UndRow>()
  const editorNameById = new Map<string, string>()

  const saAssignments: SAAssignment[] = (saAssignmentsData ?? []) as SAAssignment[]

  const [auditData, extData, undData, empRows, saEmployeesData] = await Promise.all([
    auditRead, extRead, undRead, editorsRead, saEmployeesRead,
  ])

  // Latest audit row per sound-off wins. Picked by audited_at here, not by read order, so it does not depend on how the
  // chunked pages came back.
  for (const r of auditData) {
    const cur = priorBySoId.get(r.soundoff_id)
    if (!cur || Date.parse(r.audited_at) > Date.parse(cur.audited_at)) priorBySoId.set(r.soundoff_id, r)
  }
  for (const r of extData) extBySoId.set(r.soundoff_id, r)
  for (const r of undData) undBySoId.set(r.soundoff_id, r)
  for (const r of empRows) {
    if (r.user_id) editorNameById.set(r.user_id, r.full_name ?? '')
  }

  type UirHit = { guard_id?: string | null; detachment_id: string; incident_date: string }
  const inWindow = (at: number, day: string, start: string | null, end: string | null): boolean => {
    if (!start || !end) return false
    const instant = (on: string, time: string) => Date.parse(`${on}T${time.slice(0, 5)}:00+08:00`)
    const s = instant(day, start)
    const e = instant(day, end)
    return at >= s && at < (e <= s ? instant(addDaysPHT(day, 1), end) : e)
  }
  // A night runs to the next morning, so a 2 AM report belongs to the night before (where the store had one). A report outside
  // both shifts counts under Day of its own date.
  const uirBy = new Map(detachments.map((d) => [d.id, { DS: [] as (string | null)[], NS: [] as (string | null)[], LAST: [] as (string | null)[] }]))
  for (const u of (uirsData ?? []) as UirHit[]) {
    const det = detById.get(u.detachment_id)
    const slot = uirBy.get(u.detachment_id)
    if (!det || !slot) continue
    const at = Date.parse(u.incident_date)
    const day = phtDateOf(u.incident_date)
    const hadNight = (date: string) => requiredOn(det, date).NS > 0
      || ((date === dateStr ? board.stores.get(det.id)?.night : date === prevDate ? board.stores.get(det.id)?.lastNight : null)?.duties.length ?? 0) > 0
    const nightOf = inWindow(at, day, det.duty_ds_start, det.duty_ds_end)
      ? null
      : [day, addDaysPHT(day, -1)].find((n) => inWindow(at, n, det.duty_ns_start, det.duty_ns_end) && hadNight(n)) ?? null
    const reporter = u.guard_id ?? null
    if (nightOf === dateStr) slot.NS.push(reporter)
    else if (nightOf === prevDate) slot.LAST.push(reporter)
    else if (nightOf === null && day === dateStr) slot.DS.push(reporter)
  }

  const rowById = new Map(allSoundoffs.map((r) => [r.id, r]))
  const soundoffsByDet = new Map<string, SORow[]>()
  const soundoffsByGuard = new Map<string, SORow[]>()
  for (const so of dayRows) {
    if (!soundoffsByDet.has(so.detachment_id)) soundoffsByDet.set(so.detachment_id, [])
    soundoffsByDet.get(so.detachment_id)!.push(so)
    if (!soundoffsByGuard.has(so.guard_id)) soundoffsByGuard.set(so.guard_id, [])
    soundoffsByGuard.get(so.guard_id)!.push(so)
  }

  const todayPht = getRequestTodayPHT()
  const viewing: Viewing = dateStr === todayPht ? 'today' : dateStr < todayPht ? 'past' : 'future'

  const detStatusMap = new Map<string, DetachmentStatus>()
  for (const d of detachments) {
    const detIdofs = idofsByBranch.get(d.id) ?? []
    const { idofCovers, dsBreak, nsBreak, dsBase, nsBase, DS: dsCountAuth, NS: nsCountAuth } = requiredOn(d, dateStr)
    // Drift = the legacy `detachments.ds_count` / `ns_count` static columns
    // disagree with IDOF. We only flag drift when the store has an IDOF requirement AND the
    // static column is set to a non-zero value that disagrees with IDOF — a static
    // 0 means the column was never populated (IDOF is the only source), which
    // isn't drift, it's the canonical case. A static ds_count > 0 on an NS-only
    // IDOF store (IDOF DS = 0) is drift: the required count stays 0.
    const dsDrift = idofCovers && (d.ds_count ?? 0) > 0 && d.ds_count !== dsBreak.permanent
    const nsDrift = idofCovers && (d.ns_count ?? 0) > 0 && d.ns_count !== nsBreak.permanent

    const shifts = board.stores.get(d.id)!

    const snap = (so: SORow | undefined): SoundoffSnapshot => {
      if (!so) return null
      const prior = priorBySoId.get(so.id) ?? null
      const ext = extBySoId.get(so.id) ?? null
      const und = undBySoId.get(so.id) ?? null

      // P1b: compute minutesPastEnd when the detachment has duty_*_end configured.
      // Only meaningful for end soundoffs. `so.submitted_at` is the time_out ISO.
      let minutesPastEnd: number | null = null
      let scheduledEndIso: string | null = null
      let actualOutIso: string | null = null
      if (so.type === 'end' && ext) {
        const shift = (so.shift === 'DS' || so.shift === 'NS') ? so.shift : null
        const endTimeStr = shift === 'DS' ? d.duty_ds_end : shift === 'NS' ? d.duty_ns_end : null
        if (endTimeStr) {
          // Night-shift end that's earlier than NS start (e.g., 06:00) belongs on the next day.
          const endHH = parseInt(endTimeStr.split(':')[0] ?? '0', 10)
          const isNsNextDay = shift === 'NS' && endHH < 12
          const endBase = isNsNextDay
            ? new Date(new Date(dateStr + 'T12:00:00Z').getTime() + 86400000).toISOString().split('T')[0]
            : dateStr
          const padded = endTimeStr.length === 5 ? endTimeStr + ':00' : endTimeStr
          scheduledEndIso = `${endBase}T${padded}+08:00`
          actualOutIso    = so.submitted_at
          const diffMs = new Date(actualOutIso).getTime() - new Date(scheduledEndIso).getTime()
          minutesPastEnd = diffMs > 0 ? Math.round(diffMs / 60000) : null
        }
      }

      return {
        time: so.submitted_at,
        guardName: so.employees?.full_name ?? 'Unknown',
        guardId: so.guard_id,
        id: so.id,
        type: (so.type === 'start' || so.type === 'end' || so.type === 'day_off') ? so.type : 'start',
        shift: (so.shift === 'DS' || so.shift === 'NS') ? so.shift : null,
        hoursRendered: so.hours_rendered,
        photoUrl: so.photo_url,
        photoSource: so.photo_source ?? null,
        byStaff: !!so.filed_on_behalf || isNoonPhtAnchor(so.submitted_at),
        photoLostAt: so.photo_lost_at ?? null,
        photoLostReason: so.photo_lost_reason ?? null,
        latitude: so.latitude,
        longitude: so.longitude,
        updatedAt: so.updated_at,
        submittedById: so.submitted_by,
        submittedByName: so.submitted_by ? editorNameById.get(so.submitted_by) ?? null : null,
        lastEditedById: so.last_edited_by,
        lastEditedByName: so.last_edited_by ? editorNameById.get(so.last_edited_by) ?? null : null,
        editReasonCode: so.edit_reason_code,
        editReasonDetail: so.edit_reason_detail,
        prior: prior ? {
          type: (prior.type === 'start' || prior.type === 'end' || prior.type === 'day_off') ? prior.type : null,
          shift: (prior.shift === 'DS' || prior.shift === 'NS') ? prior.shift : null,
          hoursRendered: prior.hours_rendered,
        } : null,
        extensionDetail: ext ? {
          prescribed: ext.prescribed_hours,
          actual: ext.actual_hours,
          minutesPastEnd,
        } : null,
        undertimeDetail: und ? { prescribed: und.prescribed_hours, actual: und.actual_hours } : null,
      }
    }

    const listOf = (ids: (string | null)[]) =>
      ids.map((id) => (id ? snap(rowById.get(id)) : null)).filter((s): s is NonNullable<SoundoffSnapshot> => !!s)
    const startsOf = (view: ShiftView) => listOf(view.duties.filter((duty) => duty.start).map((duty) => duty.startId))
    const endsOf = (view: ShiftView) => listOf(view.duties.flatMap((duty) => [duty.endId, duty.unmatchedStaffEndId]))

    const win = expectedShiftWindows(d, detIdofs, { date: dateStr })
    const dsDriftTip = driftForShift(win.ds) ? driftTipText(win.ds.hours, win.ds.idofRates) : null
    const nsDriftTip = driftForShift(win.ns) ? driftTipText(win.ns.hours, win.ns.idofRates) : null

    // Mobile sub-line label + the RequiredGdsCell time chip both come from the
    // single shared helper now, so Manpower and Sound-off can't disagree.
    const dsHrsLabel = win.ds.rangeLabel
    const nsHrsLabel = win.ns.rangeLabel
    const dsHoursPerDay = win.ds.hours
    const nsHoursPerDay = win.ns.hours
    const dsTimeRange = dsCountAuth > 0 ? win.ds.rangeLabel : '—'
    const nsTimeRange = nsCountAuth > 0 ? win.ns.rangeLabel : '—'

    const reports = uirBy.get(d.id)!
    const onDutyHere = cardDuties({ lastNight: shifts.lastNight, dsShift: shifts.day, nsShift: shifts.night }, viewing)
      .map(({ shift, duty }) => ({ name: duty.guardName, startTime: duty.start?.at ?? null, shift }))
    // Guards on duty while the shift can still be worked; guards who reported once it is over.
    const dsActual = shifts.day.over ? shifts.day.reported : shifts.day.have
    const nsActual = shifts.night.over ? shifts.night.reported : shifts.night.have

    detStatusMap.set(d.id, {
      id: d.id, name: d.name,
      dsCount: dsCountAuth, nsCount: nsCountAuth,
      dsHrsLabel, nsHrsLabel,
      dsTimeRange, nsTimeRange,
      dsStart: d.duty_ds_start ?? null, dsEnd: d.duty_ds_end ?? null,
      nsStart: d.duty_ns_start ?? null, nsEnd: d.duty_ns_end ?? null,
      dsHoursPerDay, nsHoursPerDay,
      dsDriftTip, nsDriftTip,
      dsOrderRates: win.ds.idofRates, nsOrderRates: win.ns.idofRates,
      onDutyGuards: onDutyHere,
      dayOffGuards: shifts.day.dayOffNames,
      dsStartList: startsOf(shifts.day), dsEndList: endsOf(shifts.day),
      nsStartList: startsOf(shifts.night), nsEndList: endsOf(shifts.night),
      lnStartList: shifts.lastNight ? startsOf(shifts.lastNight) : [],
      lnEndList: shifts.lastNight ? endsOf(shifts.lastNight) : [],
      dayOffList: listOf(shifts.day.dayOffIds),
      dsStatus: shifts.day.status, nsStatus: shifts.night.status,
      dsShift: shifts.day, nsShift: shifts.night, lastNight: shifts.lastNight,
      dsUirCount: reports.DS.length,
      nsUirCount: reports.NS.length,
      uirBy: reports,
      // The manual per-date augmentation overlay is retired — IDOF temporary
      // lines now flow entirely through `temp` (total = base + temp).
      dsRequired: {
        total: dsCountAuth, base: dsBase, temp: dsCountAuth - dsBase,
        actual: dsActual, staticCount: d.ds_count, drift: dsDrift, sourceLines: dsBreak.lines,
      },
      nsRequired: {
        total: nsCountAuth, base: nsBase, temp: nsCountAuth - nsBase,
        actual: nsActual, staticCount: d.ns_count, drift: nsDrift, sourceLines: nsBreak.lines,
      },
    })
  }

  // saAssignments + saEmployeesData were pre-fetched in Phase 3 / 4.
  const saNameById = new Map(
    saEmployeesData.map((e) => [e.id, e.full_name ?? 'Unknown SA'])
  )
  const saByDetachment = new Map<string, string>(
    saAssignments.map((a) => [a.detachment_id, a.employee_id])
  )

  // Canonical SA key + stored group from ONE snapshot (spec §5.1, §7.1). Sound-off
  // shows an SA only their own branches, but each GroupRef carries the group's FULL
  // membership so renames/joins are not refused as stale (plan clarification 1).
  // The snapshot read was started right after the client resolved (see groupsRead).
  let groupSnapshot: StoreGroupSnapshot = emptySnapshot()   // no client row: everything renders Ungrouped, nothing throws
  if (groupsRead) {
    const g = await groupsRead
    groupSnapshot = g.snapshot
    if (g.failed) groupsUnavailable = true
  }
  // Manpower keeps the Ungrouped reliever on the first store by name among ALL the SA's active ungrouped stores. A store the viewer
  // cannot see stays in the running; one they can see that is not drawn has no requirement, so Manpower does not draw it either.
  const firstUngrouped = (saKey: string) => groupSnapshot.branches
    .filter((b) => b.saKey === saKey && b.storeGroup == null && isActiveStatus(b.status) && (detStatusMap.has(b.id) || !detMetaById.has(b.id)))
    .sort((a, b) => a.name.localeCompare(b.name))[0]?.id
  const saSections: SASection[] = !includeGroups ? [] : groupForManpower(
    [...detStatusMap.values()], groupSnapshot, saNameById, 'No SA Assigned', { includeHidden: false },
  ).map((sa) => {
    const drawn = new Set<GroupRef>()
    for (const bk of sa.buckets) if (bk.kind === 'group') drawn.add(bk.ref)
    return {
      saKey: sa.saKey,
      saName: sa.saLabel,
      groups: sa.buckets.flatMap((bk): GroupSection[] =>
        bk.kind === 'hidden' ? []
          : bk.kind === 'group' ? [{ group: bk.ref, detachments: bk.branches }]
          : [{ group: null, detachments: bk.branches, firstId: firstUngrouped(sa.saKey) }]),
      // A target that is also a drawn group keeps the SAME object, so the RSC payload writes it once (identity dedupe).
      // The rest are slimmed: MoveToGroupButton never reads a target's members / relieverId, and only the groups not
      // drawn here (includeHidden: false) would otherwise ship their full member list through `targets` alone.
      targets: sa.targets.map((t): MoveTarget => drawn.has(t)
        ? t
        : { storeGroup: t.storeGroup, name: t.name, anchorId: t.anchorId, memberIds: t.memberIds }),
    }
  })

  const saGroupMap = new Map<string, SAGroup>()
  // The panel lists the board's day-offs, so it agrees with the grid (a morning End of last night's duty cancels none).
  for (const [detId, { day }] of board.stores) {
    if (day.dayOffNames.length === 0) continue
    const off = new Set(day.dayOffIds)
    // detStatusMap only holds rendered (active + IDOF) detachments, so a
    // day-off filed at a terminated / no-IDOF store falls through to the
    // full-list metadata before the raw UUID.
    const detName = detStatusMap.get(detId)?.name ?? detMetaById.get(detId)?.name ?? detId
    // Same SA as the grid beside it: the canonical key from the snapshot (D6), labelled by the same helper. A store the
    // snapshot does not carry (includeGroups:false, or the loader failed) falls back to the junction map.
    const legacySaId = saByDetachment.get(detId) ?? null
    const key     = groupSnapshot.saKeyById.get(detId) ?? legacySaId ?? 'unassigned'
    const saName  = saLabelFor(key, groupSnapshot.rawLabelBySaKey, saNameById, 'No SA Assigned')

    if (!saGroupMap.has(key)) saGroupMap.set(key, { saKey: key, saName, guards: [] })
    const detSOs = (soundoffsByDet.get(detId) ?? []).filter((so) => off.has(so.id))
    for (const so of detSOs) {
      const guardSOs = soundoffsByGuard.get(so.guard_id) ?? []
      const startSOs = guardSOs.filter((s) => s.type === 'start')
      const endSOs   = guardSOs.filter((s) => s.type === 'end')
      const lastStartSO = startSOs.length ? startSOs[startSOs.length - 1] : null
      const lastEndSO   = endSOs.length   ? endSOs[endSOs.length - 1]     : null
      saGroupMap.get(key)!.guards.push({
        guardId: so.guard_id,
        detachmentId: detId,
        dayOffId: so.id,
        guardName: so.employees?.full_name ?? 'Unknown',
        detachmentName: detName,
        submittedAt: so.submitted_at,
        lastStart: lastStartSO ? {
          time: lastStartSO.submitted_at,
          branchName: detStatusMap.get(lastStartSO.detachment_id)?.name ?? detMetaById.get(lastStartSO.detachment_id)?.name ?? detName,
        } : null,
        lastEnd: lastEndSO ? {
          time: lastEndSO.submitted_at,
          branchName: detStatusMap.get(lastEndSO.detachment_id)?.name ?? detMetaById.get(lastEndSO.detachment_id)?.name ?? detName,
        } : null,
      })
    }
  }

  const saGroups = [...saGroupMap.values()].sort((a, b) => a.saName.localeCompare(b.saName))
  const dayOffTotal = saGroups.reduce((acc, g) => acc + g.guards.length, 0)

  const today = new Date(`${dateStr}T12:00:00+08:00`).toLocaleDateString('en-PH', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  const stats = countCoverage([...detStatusMap.values()], viewing)

  return {
    saSections,
    saGroups,
    dayOffTotal,
    today,
    dateValue: dateStr,
    stats,
    viewing,
    nowMs,
    nextChangeAt: board.nextChangeAt,
    clientId: clientId ?? null,
    groupsUnavailable,
    unmatchedSoundoffs,
    hiddenActiveNoIdof,
    reusedPhotoIds,
  }
}
