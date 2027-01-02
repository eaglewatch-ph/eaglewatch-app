import type { IdofEntry } from '@/types/master-lists'
import type { IdofHoursLine } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/idof-hours-change'
import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

/** Format a "HH:MM:SS" or "HH:MM" Postgres time into "7AM" / "7:30PM" */
export function formatTime12(t: string | null): string {
  if (!t) return ''
  const [hStr, mStr] = t.split(':')
  const h = parseInt(hStr, 10)
  const m = parseInt(mStr, 10)
  const suffix = h >= 12 ? 'PM' : 'AM'
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
  return m ? `${h12}:${String(m).padStart(2, '0')}${suffix}` : `${h12}${suffix}`
}

/** Hours between two "HH:MM:SS" times, handling overnight wrap */
export function hoursBetween(startT: string | null, endT: string | null): number {
  if (!startT || !endT) return 0
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number)
    return h * 60 + (m || 0)
  }
  let diff = toMin(endT) - toMin(startT)
  if (diff <= 0) diff += 24 * 60
  return +(diff / 60).toFixed(1)
}

/** The one message for a duty window longer than 12 h (UI, server actions, and the DB's 23514 mapped to it). */
export const DUTY_WINDOW_MAX_MESSAGE = 'A shift can be at most 12 hours'

/** Owner rule 2026-12-04: a shift window (start → end, wrapping past midnight) is at most 12 h, and start = end (24 h) or a
 *  zero-length wrap (24:00 -> 00:00) is refused. Returns the message, or null when the window is fine. A window missing either side (no window) is fine. Mirrors
 *  the detachments_duty_{ds,ns}_window_max_12h constraints. Unlike hoursBetween, it does not read start = end as 24 h and pass. */
export function dutyWindowError(startT: string | null | undefined, endT: string | null | undefined): string | null {
  if (!startT || !endT) return null
  // Seconds count (the DB CHECK compares the full time value): 06:00:00 -> 18:00:01 is over 12 h.
  const toSec = (t: string) => {
    const [h, m, sec] = t.split(':').map(Number)
    return h * 3600 + (m || 0) * 60 + (sec || 0)
  }
  let diff = toSec(endT) - toSec(startT)
  if (diff < 0) diff += 24 * 3600
  // Wrapped length must be 1 min to 12 h: start = end (24 h) and a zero-length wrap (24:00 -> 00:00) are both refused.
  return diff < 60 || diff > 12 * 3600 ? DUTY_WINDOW_MAX_MESSAGE : null
}

/** True when a thrown/returned DB error is the duty-window check (23514) — either constraint or the RPC's own raise. */
export function isDutyWindowDbError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false
  return err.code === '23514' && (/duty_(ds|ns)_window_max_12h/.test(err.message ?? '') || (err.message ?? '').includes(DUTY_WINDOW_MAX_MESSAGE))
}

/** Derive DS/NS duty time labels from IDOF entries (fallback when explicit
 *  duty_*_start/end isn't set on the detachment). IDOFs only carry
 *  hours_per_day, not start/end clock times — so when explicit times are
 *  missing we just render "X hrs". A row contributes to DS if any of its
 *  DS counts are non-zero (similarly for NS) so a single dual-shift IDOF
 *  row populates both labels. */
export function dutyTimeForBranch(idofs: IdofEntry[]): { ds: string; ns: string } {
  const active = idofs.filter((e) => !isSavedCountStandIn(e) && e.request_type === 'increase' && e.post_type === 'permanent')
  const dayIdof   = active.find((e) => sumDs(e) > 0)
  const nightIdof = active.find((e) => sumNs(e) > 0)
  const dsHours = dayIdof   ? Number(dayIdof.hours_per_day)   : 0
  const nsHours = nightIdof ? Number(nightIdof.hours_per_day) : 0
  return {
    ds: dsHours > 0 ? `${dsHours} hrs` : '—',
    ns: nsHours > 0 ? `${nsHours} hrs` : '—',
  }
}

const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

export function sumDs(e: IdofEntry): number {
  const r = e as unknown as Record<string, number | null>
  return DS_DOW_KEYS.reduce((acc, k) => acc + Number(r[k] ?? 0), 0)
}
export function sumNs(e: IdofEntry): number {
  const r = e as unknown as Record<string, number | null>
  return NS_DOW_KEYS.reduce((acc, k) => acc + Number(r[k] ?? 0), 0)
}

/** Signed (unclamped) guard-count contribution of a single post_type for
 *  (date, shift) — same DOW/date-range logic as authorizedGdsForDate but
 *  WITHOUT its final `Math.max(0, …)` clamp, so a
 *  decrease-only temporary line can report negative. Building block for both
 *  authorizedGdsForDate (permanent, clamped) and authorizedGdsForDateWithTemp
 *  (permanent + temporary, clamped jointly). */
export function signedGdsForDate(
  idofs: IdofEntry[],
  dateStr: string,
  shift: 'day' | 'night',
  postType: 'permanent' | 'temporary',
): number {
  const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay()
  const key = (shift === 'day' ? DS_DOW_KEYS : NS_DOW_KEYS)[dow]
  let n = 0
  for (const i of idofs) {
    if (i.post_type !== postType) continue
    if (i.start_date && dateStr < i.start_date) continue
    if (i.end_date && dateStr > i.end_date) continue
    const idofRow = i as unknown as Record<string, number | null>
    const dayCount = Number(idofRow[key] ?? 0)
    if (dayCount === 0) continue
    n += (i.request_type === 'increase' ? 1 : -1) * dayCount
  }
  return n
}

/**
 * Authorized guard count for a given (detachment, date, shift), derived from
 * the IDOF ledger. Respects:
 *   - day-of-week (sun_count..sat_count) — staffing can vary by day
 *   - validity window (start_date / end_date)
 *   - increase / decrease arithmetic — decreases subtract
 *   - multiple lines for the same shift — all summed
 *
 * This is the canonical "required" count for sound-off compliance and
 * mirrors the DMC pivot table's authByDet computation.
 */
export function authorizedGdsForDate(
  idofs: IdofEntry[],
  dateStr: string,
  shift: 'day' | 'night',
  postType: 'permanent' | 'temporary' = 'permanent',
): number {
  return Math.max(0, signedGdsForDate(idofs, dateStr, shift, postType))
}

/**
 * Authorized man-hours for (detachment, date, shift) from the PERMANENT IDOF
 * ledger: Σ sign × that weekday's count × the line's own hours_per_day, clamped
 * at 0 per shift. The one-day form of the billed math — keep in sync with
 * computeBilledHours (lib/manhour/period-snapshot-pure.ts) and the Manhour
 * Deviation loader's daily hours (same `?? 8`, same per-shift clamp). A line
 * at 10h and a current 12h duty window give 10 here: the ledger, not the window.
 */
export function authorizedHoursForDate(
  idofs: IdofEntry[],
  dateStr: string,
  shift: 'day' | 'night',
): number {
  const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay()
  const key = (shift === 'day' ? DS_DOW_KEYS : NS_DOW_KEYS)[dow]
  let hrs = 0
  for (const i of idofs) {
    if (i.post_type !== 'permanent') continue
    if (i.start_date && dateStr < i.start_date) continue
    if (i.end_date && dateStr > i.end_date) continue
    const idofRow = i as unknown as Record<string, number | null>
    const dayCount = Number(idofRow[key] ?? 0)
    if (dayCount === 0) continue
    hrs += (i.request_type === 'increase' ? 1 : -1) * dayCount * Number(i.hours_per_day ?? 8)
  }
  return Math.max(0, hrs)
}

/**
 * Authorized guard count for (detachment, date, shift) judged against
 * PERMANENT + TEMPORARY authorization (owner decision 2026-09-24) — the
 * headcount analogue of computeTemporaryHoursByShift
 * (lib/manhour/period-snapshot-pure.ts). Returns:
 *   - permanent: the billed/standing count — same value authorizedGdsForDate
 *     returns for postType='permanent'. UNCHANGED in meaning.
 *   - temporary: signed delta — augmentation (+) or temporary reduction (−).
 *     Computed as clamp(perm+temp,0) − clamp(perm,0) so a reduction can never
 *     push effective headcount below zero, however large the decrease line.
 *   - effective: clamp(perm+temp,0) — the count a shortfall/excess check
 *     should compare `present` against instead of `permanent` alone.
 */
export function authorizedGdsForDateWithTemp(
  idofs: IdofEntry[],
  dateStr: string,
  shift: 'day' | 'night',
): { permanent: number; temporary: number; effective: number } {
  const permSigned = signedGdsForDate(idofs, dateStr, shift, 'permanent')
  const tempSigned = signedGdsForDate(idofs, dateStr, shift, 'temporary')
  const permanent = Math.max(0, permSigned)
  const effective = Math.max(0, permSigned + tempSigned)
  return { permanent, temporary: effective - permanent, effective }
}

/**
 * Which source decides a store's guard count — decided per STORE, ignoring dates
 * (CLAUDE.md invariant #3, same rule as the sound-off monitor). True once the store
 * carries ANY PERMANENT IDOF row with a per-day count in either shift (ended and
 * not-yet-started rows included): the IDOF ledger is then the source for BOTH shifts on
 * EVERY date, and a date the IDOF does not cover reads 0 from the ledger. A store with
 * only TEMPORARY rows (augmentation / reduction) or none is not covered: it uses the
 * saved detachments.ds_count/ns_count with the live temporary delta on top
 * (staticGdsWithTemp). (DAR adds one exception for dates before the first permanent
 * IDOF: see idofSourceForDate.)
 */
export function idofCoversStore(idofs: IdofEntry[]): boolean {
  return idofs.some((i) => i.post_type === 'permanent' && sumDs(i) + sumNs(i) > 0)
}

/**
 * The saved static count plus the LIVE temporary delta on `date` (augmentation +,
 * temporary reduction −), clamped jointly at 0 per shift. The count for a store the
 * permanent IDOF does not decide (idofCoversStore false, or DAR's idofSourceForDate false).
 */
export function staticGdsWithTemp(
  staticCount: number | null | undefined,
  idofs: IdofEntry[],
  date: string,
  shift: 'day' | 'night',
): number {
  return Math.max(0, (staticCount ?? 0) + signedGdsForDate(idofs, date, shift, 'temporary'))
}

const ACTIVE_STATUSES = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
type StoreStatics = { ds_count: number | null; ns_count: number | null; status?: string | null; start_date: string | null }

/** The store fields countLedgerForStore needs. `status` and `start_date` are REQUIRED so a loader that forgets to select them fails typecheck. */
export type SavedCountStore = { id: string; ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }

export const SAVED_COUNT_STANDIN_PREFIX = 'saved-count:'

/** True for the synthetic row countLedgerForStore adds. Tolerates rows with no `id` (some loaders select none). */
export function isSavedCountStandIn(e: Partial<Pick<IdofEntry, 'id'>>): boolean {
  return typeof e.id === 'string' && e.id.startsWith(SAVED_COUNT_STANDIN_PREFIX)
}

/**
 * The store's IDOF rows plus, for an ACTIVE store no permanent IDOF covers (`covered` false) whose saved
 * ds_count + ns_count > 0, ONE stand-in PERMANENT `increase` row carrying the saved counts on every weekday, with
 * no end date. Its start_date is the store's own start_date (#2386: the saved count applies from the store's start
 * date; NULL = every date). Every count helper (authorizedGdsForDate*, requiredGuardsForDate, hasLiveRequirement,
 * shiftHasPost, buildPoolAtom) then gives the per-store rule's answer
 * unchanged: saved + live temporary delta, clamped at 0 per shift. A terminated store, a covered store (whatever its
 * stale saved count says) and a 0/0 store get the rows back unchanged.
 *
 * COUNT helpers only. Windows, rates, drift, hours and every list of IDOF rows take the REAL rows; the stand-in is
 * never listed, shown as an IDOF line or persisted. `covered` is REQUIRED: pass idofCoversStore(rows) only when
 * `rows` are ALL the store's IDOF rows (every date); a date-filtered or column-limited read passes the answer from
 * loadPermanentCoverage (lib/idof/permanent-coverage.ts).
 */
export function countLedgerForStore(idofs: IdofEntry[], store: SavedCountStore, covered: boolean): IdofEntry[] {
  if (covered || !ACTIVE_STATUSES.has(store.status)) return idofs
  const ds = Number(store.ds_count ?? 0)
  const ns = Number(store.ns_count ?? 0)
  if (ds + ns <= 0) return idofs
  const standIn = {
    id: `${SAVED_COUNT_STANDIN_PREFIX}${store.id}`,
    detachment_id: store.id,
    post_assignment: 'Saved count',
    request_type: 'increase',
    shift: 'day',
    post_type: 'permanent',
    request_date: null,
    start_date: store.start_date ?? '',
    end_date: null,
    hours_per_day: 0,
    idof_number: null,
    idof_type: null,
    ...Object.fromEntries([...DS_DOW_KEYS].map((k) => [k, ds])),
    ...Object.fromEntries([...NS_DOW_KEYS].map((k) => [k, ns])),
    mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0, sun_count: 0,
    remarks: null,
    attachment_url: null,
    photo_urls: [],
    created_at: '',
    created_by: null,
    flag_missing_data_reason: null,
  } as unknown as IdofEntry
  return [...idofs, standIn]
}

/**
 * Total guards a store requires on `date`, whichever source decides it: the IDOF ledger when a permanent IDOF
 * covers the store, else the saved ds_count/ns_count plus the live temporary delta (via countLedgerForStore), per
 * shift. A caller that passes no status is treated as active. `idofs` must be ALL the store's IDOF rows.
 */
export function requiredGuardsForStore(
  idofs: IdofEntry[],
  date: string,
  statics: StoreStatics,
): number {
  return requiredGuardsForDate(countLedgerForStore(idofs, storeForStatics(idofs, statics), idofCoversStore(idofs)), date)
}

const storeForStatics = (idofs: IdofEntry[], statics: StoreStatics): SavedCountStore => ({
  id: idofs[0]?.detachment_id ?? '',
  ds_count: statics.ds_count,
  ns_count: statics.ns_count,
  status: statics.status ?? 'operational',
  start_date: statics.start_date,
})

/**
 * DAR's per-date source: true when the IDOF ledger decides `date`'s headcount,
 * false when the saved detachments.ds_count/ns_count (plus the live temporary delta,
 * staticGdsWithTemp) apply. Like idofCoversStore (CLAUDE.md invariant #3: permanent rows
 * decide, a temporary-only store never switches to the ledger) except for work dates
 * BEFORE the earliest start_date among the store's PERMANENT IDOF rows with counts: the
 * first permanent IDOF has not taken effect yet, so the static fallback still
 * authorizes those dates (submit and amend). An ENDED permanent IDOF keeps reading 0
 * from the ledger; a row with no start_date has always been in effect. Used by
 * submit-core and both DAR pages — keep them identical.
 */
export function idofSourceForDate(idofs: IdofEntry[], date: string): boolean {
  const counted = idofs.filter((i) => i.post_type === 'permanent' && sumDs(i) + sumNs(i) > 0)
  if (counted.length === 0) return false
  return counted.some((i) => !i.start_date || date >= i.start_date)
}

/**
 * DAR's per-shift authorized figures on `date` (idofSourceForDate rule: permanent IDOF rows decide, except before the
 * first permanent one starts; otherwise the saved counts plus the live temporary delta). One definition for both DAR
 * pages and the DAR list, so the list's Mismatch cell can never disagree with the DAR page. `idofs` must hold every
 * permanent row of the store (any dates) plus the temporary rows live on `date`.
 */
export function darAuthorizedForDate(
  idofs: IdofEntry[],
  date: string,
  saved: { ds_count: number | null; ns_count: number | null },
): { idofCovers: boolean; dsPerm: number; dsTotal: number; nsPerm: number; nsTotal: number } {
  const dsPerm = authorizedGdsForDate(idofs, date, 'day', 'permanent')
  const dsTemp = authorizedGdsForDate(idofs, date, 'day', 'temporary')
  const nsPerm = authorizedGdsForDate(idofs, date, 'night', 'permanent')
  const nsTemp = authorizedGdsForDate(idofs, date, 'night', 'temporary')
  const idofCovers = idofSourceForDate(idofs, date)
  return {
    idofCovers,
    dsPerm: idofCovers ? dsPerm : (saved.ds_count ?? 0),
    dsTotal: idofCovers ? dsPerm + dsTemp : staticGdsWithTemp(saved.ds_count, idofs, date, 'day'),
    nsPerm: idofCovers ? nsPerm : (saved.ns_count ?? 0),
    nsTotal: idofCovers ? nsPerm + nsTemp : staticGdsWithTemp(saved.ns_count, idofs, date, 'night'),
  }
}

/**
 * Total guards the ledger it is given requires on `date`: effective day + effective night
 * (permanent + temporary, jointly clamped per shift). 0 when no row covers the date. Pass the
 * COUNT ledger (countLedgerForStore) so a store no permanent IDOF decides reads its saved counts
 * plus the temporary delta; a raw IDOF array reads the ledger only (billing-style readers stay
 * ledger-only on purpose, CLAUDE.md invariant #3).
 */
export function requiredGuardsForDate(idofs: IdofEntry[], date: string): number {
  return (
    authorizedGdsForDateWithTemp(idofs, date, 'day').effective +
    authorizedGdsForDateWithTemp(idofs, date, 'night').effective
  )
}

/**
 * True if the detachment carries a NET-positive authorized requirement on at
 * least one day of the week containing `refDate`, across both shifts and both
 * permanent + temporary posts.
 *
 * Why this exists instead of a plain "has any IDOF row" check: an IDOF
 * reduction is filed as a NEW `decrease` row rather than deleting the original
 * `increase`, so a store can keep IDOF rows that net to zero. Row-existence
 * would keep such a store on the manpower / sound-off grids forever; netting
 * the ledger via `authorizedGdsForDate` drops it once its authorization has
 * been fully reduced away. The whole-week scan keeps a store that is
 * legitimately unstaffed on SOME weekdays (e.g. closed Sundays) visible every
 * day — only a store that nets to zero on EVERY day of the week is hidden.
 */
export function hasLiveRequirement(idofs: IdofEntry[], refDate: string): boolean {
  if (idofs.length === 0) return false
  const dow = dayOfWeekPHT(refDate)
  // A ledger carrying the saved-count stand-in is judged jointly (saved + temporary, clamped), as the saved-count
  // branch of shiftHasPostForStore always was. A REAL ledger keeps the separate permanent / temporary test, so a
  // covered store with a permanent post temporarily reduced to zero stays live (no "Terminate store" suggestion).
  const joint = idofs.some(isSavedCountStandIn)
  for (let i = 0; i < 7; i++) {
    const ds = addDaysPHT(refDate, i - dow)
    if (joint) {
      if (authorizedGdsForDateWithTemp(idofs, ds, 'day').effective > 0) return true
      if (authorizedGdsForDateWithTemp(idofs, ds, 'night').effective > 0) return true
      continue
    }
    for (const postType of ['permanent', 'temporary'] as const) {
      if (authorizedGdsForDate(idofs, ds, 'day', postType) > 0) return true
      if (authorizedGdsForDate(idofs, ds, 'night', postType) > 0) return true
    }
  }
  return false
}

/** "HH:MM[:SS]" → decimal hours (7.5 for 07:30); null when blank. */
export function parseTimeToHours(t: string | null | undefined): number | null {
  if (!t) return null
  const [h, m] = t.split(':').map(Number)
  if (Number.isNaN(h)) return null
  return h + (Number.isNaN(m) ? 0 : m) / 60
}

/** Decimal clock hour → "7AM" / "7:30PM"; wraps mod 24. */
export function fmtClockHour(h: number): string {
  const total = ((Math.round(h * 60) % 1440) + 1440) % 1440
  const hh = Math.floor(total / 60)
  const mm = total % 60
  const suffix = hh >= 12 ? 'PM' : 'AM'
  const h12 = hh === 0 ? 12 : hh > 12 ? hh - 12 : hh
  return mm ? `${h12}:${String(mm).padStart(2, '0')}${suffix}` : `${h12}${suffix}`
}

/** "HH:MM[:SS]" + decimal hours → "HH:MM:SS"; wraps mod 24. */
export function addHoursToTime(start: string, hours: number): string {
  const base = parseTimeToHours(start) ?? 0
  const total = ((Math.round((base + hours) * 60) % 1440) + 1440) % 1440
  const hh = Math.floor(total / 60)
  const mm = total % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`
}

/** Hours for display: whole numbers bare, otherwise one decimal ("10" / "10.5"). */
export function fmtHrs(h: number): string {
  return Number.isInteger(h) ? String(h) : h.toFixed(1)
}

/** Canonical duty-window↔IDOF drift tooltip. The IDOF side lists every distinct
 *  contributing rate ("12h, 8h") so a mixed-rate shift reads honestly. */
export function driftTipText(windowHours: number, idofRates: number[]): string {
  const idofPart = idofRates.length ? idofRates.map((r) => `${fmtHrs(r)}h`).join(', ') : '0h'
  return `Duty window ${fmtHrs(windowHours)}h ≠ authorized IDOF ${idofPart}`
}

export type IdofSourceLine = {
  shift: 'day' | 'night'
  postType: 'permanent' | 'temporary'
  requestType: 'increase' | 'decrease'
  dayCount: number
  hoursPerDay: number | null
  startDate: string | null
  endDate: string | null
}

/**
 * Full breakdown of authorized headcount for a (detachment, date, shift),
 * surfaced in the Required cell tooltip. Returns the contributing IDOF
 * source lines so the SA can trace each component back to a masterlist
 * row without leaving the page.
 *
 * `temporary` is the SIGNED change temporary lines make to the requirement —
 * clamp(perm+temp,0) − clamp(perm,0), the same delta authorizedGdsForDateWithTemp
 * reports — so `permanent + temporary` is always the EFFECTIVE count: an
 * augmentation adds, a temporary reduction subtracts (never below zero). It
 * used to be clamp(temp,0) on its own, which silently dropped every temporary
 * reduction from each `permanent + temporary` caller (owner decision
 * 2026-09-24: operational verdicts judge against permanent + temporary).
 */
export function authorizedGdsBreakdown(
  idofs: IdofEntry[],
  dateStr: string,
  shift: 'day' | 'night',
): { permanent: number; temporary: number; lines: IdofSourceLine[] } {
  const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay()
  const key = (shift === 'day' ? DS_DOW_KEYS : NS_DOW_KEYS)[dow]
  let perm = 0, temp = 0
  const lines: IdofSourceLine[] = []
  for (const i of idofs) {
    if (i.start_date && dateStr < i.start_date) continue
    if (i.end_date && dateStr > i.end_date) continue
    const idofRow = i as unknown as Record<string, number | null>
    const dayCount = Number(idofRow[key] ?? 0)
    if (dayCount === 0) continue
    const signed = (i.request_type === 'increase' ? 1 : -1) * dayCount
    if (i.post_type === 'permanent') perm += signed
    else if (i.post_type === 'temporary') temp += signed
    lines.push({
      shift,
      postType: i.post_type as 'permanent' | 'temporary',
      requestType: i.request_type as 'increase' | 'decrease',
      dayCount,
      hoursPerDay: i.hours_per_day != null ? Number(i.hours_per_day) : null,
      startDate: i.start_date ?? null,
      endDate: i.end_date ?? null,
    })
  }
  const permanent = Math.max(0, perm)
  return { permanent, temporary: Math.max(0, perm + temp) - permanent, lines }
}

export type WindowSource = 'explicit' | 'derived'

export interface ShiftWindow {
  startH: number        // decimal clock hour
  endH: number          // may exceed 24 (wraps); render mod 24
  hours: number         // display length: explicit window, or idofHours ?? 12
  idofHours: number | null  // representative contributing IDOF hours (smallest rate), null when none
  idofRates: number[]       // distinct contributing IDOF hours, sorted asc; [] when none
  rangeLabel: string    // "6AM-2PM"
  source: WindowSource
}

export interface ExpectedShiftWindows { ds: ShiftWindow; ns: ShiftWindow; cutoffH: number }

export interface DutyWindowInput {
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
  shift_cutoff_time: string | null
}

/** The rate a row authorizes; null / 0 / NaN read as 12. */
const rateOf = (e: IdofEntry): number => Number(e.hours_per_day) || 12

/**
 * Real permanent `increase` IDOF rows contributing to a shift (date-effective) whose rate is still authorized.
 * A cancellation is a NEW `decrease` row, so with a date the rows are netted: per weekday, increases minus decreases
 * for each rate and over all rates. A rate is live when some weekday has both nets above 0; a decrease at a rate no
 * increase carries cancels another rate only by taking the weekday's total to 0 or less. `idofs` must therefore
 * include the decrease rows. Without a date nothing is netted: a decrease that has not started would cancel early.
 */
export function idofRowsForShift(idofs: IdofEntry[], shift: 'ds' | 'ns', dateStr?: string): IdofEntry[] {
  const keys = shift === 'ds' ? DS_DOW_KEYS : NS_DOW_KEYS
  const count = (e: IdofEntry, k: (typeof keys)[number]) => Number((e as unknown as Record<string, number | null>)[k] ?? 0)
  const effective = idofs.filter((e) => {
    if (isSavedCountStandIn(e)) return false // count-only stand-in: never an IDOF line, rate or window
    if (e.post_type !== 'permanent') return false
    if (dateStr && e.start_date && dateStr < e.start_date) return false
    if (dateStr && e.end_date && dateStr > e.end_date) return false
    return true
  })
  const increases = effective.filter((e) => e.request_type === 'increase' && keys.some((k) => count(e, k) > 0))
  if (!dateStr) return increases
  const net = (k: (typeof keys)[number], rows: IdofEntry[]) =>
    rows.reduce((n, e) => n + (e.request_type === 'increase' ? 1 : -1) * count(e, k), 0)
  return increases.filter((row) => {
    const sameRate = effective.filter((e) => rateOf(e) === rateOf(row))
    return keys.some((k) => count(row, k) > 0 && net(k, sameRate) > 0 && net(k, effective) > 0)
  })
}

/** The displayed (first) contributing IDOF row for a shift, or null. */
export function activeIdofForShift(idofs: IdofEntry[], shift: 'ds' | 'ns', dateStr?: string): IdofEntry | null {
  return idofRowsForShift(idofs, shift, dateStr)[0] ?? null
}

/** Distinct, normalized hours_per_day rates among the rows contributing to a
 *  shift (idofRowsForShift: date-effective, cancelled rates netted out). Same coercion as the single-value
 *  path: null/0/NaN → 12. Sorted ascending, deduped; [] when none contribute. */
export function idofRatesForShift(idofs: IdofEntry[], shift: 'ds' | 'ns', dateStr?: string): number[] {
  const set = new Set<number>()
  for (const r of idofRowsForShift(idofs, shift, dateStr)) set.add(rateOf(r))
  return [...set].sort((a, b) => a - b)
}

/** The representative single IDOF hours value for a shift (smallest rate), kept
 *  for single-value displays. null when no row contributes. */
function idofHoursForShift(idofs: IdofEntry[], shift: 'ds' | 'ns', dateStr?: string): number | null {
  return idofRatesForShift(idofs, shift, dateStr)[0] ?? null
}

function buildWindow(start: string | null, end: string | null, derivedStartH: number, idofRates: number[]): ShiftWindow {
  const idofHours = idofRates[0] ?? null
  if (start && end) {
    const startH = parseTimeToHours(start) ?? 0
    const hours = hoursBetween(start, end)
    return { startH, endH: startH + hours, hours, idofHours, idofRates, rangeLabel: `${formatTime12(start)}-${formatTime12(end)}`, source: 'explicit' }
  }
  const hours = idofHours ?? 12
  return { startH: derivedStartH, endH: derivedStartH + hours, hours, idofHours, idofRates, rangeLabel: `${fmtClockHour(derivedStartH)}-${fmtClockHour(derivedStartH + hours)}`, source: 'derived' }
}

/**
 * Single source of truth for a store's DS/NS shift windows, used by both the
 * Manpower and Sound-off tabs. Explicit duty_*_start/end win; otherwise the
 * window is derived from shift_cutoff_time (default 7AM) + the IDOF
 * hours_per_day. NS starts when DS ends. The helper never gates on count —
 * consumers keep their own `count > 0 ? … : '—'` decision.
 */
export function expectedShiftWindows(det: DutyWindowInput, idofs: IdofEntry[], opts?: { date?: string }): ExpectedShiftWindows {
  const cutoffH = parseTimeToHours(det.shift_cutoff_time) ?? 7
  const ds = buildWindow(det.duty_ds_start, det.duty_ds_end, cutoffH, idofRatesForShift(idofs, 'ds', opts?.date))
  const ns = buildWindow(det.duty_ns_start, det.duty_ns_end, ds.endH, idofRatesForShift(idofs, 'ns', opts?.date))
  return { ds, ns, cutoffH }
}

/** True when an explicit duty window can't be reconciled with the contributing
 *  IDOF rates: a single rate that differs, OR ≥2 distinct rates (one window
 *  can't equal two values). Derived windows / no rates never drift. */
export function isDutyIdofDrift(source: WindowSource | undefined, windowHours: number, idofRates: number[]): boolean {
  if (source !== 'explicit' || idofRates.length === 0) return false
  return !(idofRates.length === 1 && idofRates[0] === windowHours)
}
export function driftForShift(w: ShiftWindow | null | undefined): boolean {
  return !!w && isDutyIdofDrift(w.source, w.hours, w.idofRates)
}

/**
 * True when a shift carries a NET-positive authorized post on at least one day
 * of the week containing `refDate` — netting the IDOF ledger (increase −
 * decrease) across permanent + temporary, exactly like `hasLiveRequirement` but
 * for a single shift. Roster consumers gate the DS/NS window + hours cells on
 * this: `expectedShiftWindows` fabricates a default 12h window for a shift with
 * no post, so a consumer must gate or it shows a phantom shift (e.g. a "7AM-7PM
 * / 12" Day Shift on an NS-only single-post store).
 *
 * Why this nets rather than checking for a contributing row: an IDOF reduction
 * is filed as a NEW `decrease` row (not a delete) — CLAUDE.md invariant #3 — so
 * a shift whose post was removed still has its original `increase` row. Checking
 * `idofRatesForShift(...).length > 0` would keep that retired shift on the grid
 * forever (this bit McDo Lagro: a DS post added then decreased away still showed
 * a 7AM-7PM Day Shift). Mirrors the Sound-off page's `count > 0 ? window : '—'`.
 */
export function shiftHasPost(idofs: IdofEntry[], shift: 'ds' | 'ns', refDate: string): boolean {
  return shiftHasPostInWeekFrom(idofs, shift, addDaysPHT(refDate, -dayOfWeekPHT(refDate)))
}

/** The same netted test over the seven days starting at `startDate`. Pass today to ask "is this post still there from
 *  now on?": shiftHasPost keeps saying yes until Sunday after a mid-week reduction. */
export function shiftHasPostInWeekFrom(idofs: IdofEntry[], shift: 'ds' | 'ns', startDate: string): boolean {
  if (idofs.length === 0) return false
  const dbShift = shift === 'ds' ? 'day' : 'night'
  const joint = idofs.some(isSavedCountStandIn) // same joint test as hasLiveRequirement, only for a stand-in ledger
  for (let i = 0; i < 7; i++) {
    const ds = addDaysPHT(startDate, i)
    if (joint) {
      if (authorizedGdsForDateWithTemp(idofs, ds, dbShift).effective > 0) return true
      continue
    }
    for (const postType of ['permanent', 'temporary'] as const) {
      if (authorizedGdsForDate(idofs, ds, dbShift, postType) > 0) return true
    }
  }
  return false
}

/**
 * shiftHasPost under the per-store source rule (CLAUDE.md invariant #3): a store a permanent IDOF
 * decides keeps the ledger reading (shiftHasPost); any other store has a post on a shift when its
 * saved count + live temporary delta is > 0 on some day of the week containing `refDate` (the
 * countLedgerForStore stand-in). `idofs` must be ALL the store's IDOF rows.
 */
export function shiftHasPostForStore(
  idofs: IdofEntry[],
  shift: 'ds' | 'ns',
  refDate: string,
  statics: StoreStatics,
): boolean {
  return shiftHasPost(countLedgerForStore(idofs, storeForStatics(idofs, statics), idofCoversStore(idofs)), shift, refDate)
}

export interface DriftingStore {
  detachmentId: string
  name: string
  shift: 'ds' | 'ns'
  windowStart: string | null   // explicit window start (null disables the window-reshape option)
  windowHours: number          // N — the duty-window length
  idofHours: number            // representative (smallest) IDOF hours; drift guarantees ≥1 rate
  idofRates: number[]          // distinct contributing IDOF rates (sorted asc)
  canReshapeWindow: boolean    // true iff one duty window can represent the IDOF side (single rate)
  idofRows: DriftIdofRow[]
}

/** A contributing IDOF line of a drifting shift: what the popover lists and what the dated hours change is sent. */
export interface DriftIdofRow {
  id: string
  idofNumber: string | null
  currentHours: number
  /** The stored hours, start and end as shown: the write is refused if the line no longer reads like this. */
  hours: number | null
  startDate: string | null
  endDate: string | null
  /** Guards on both shifts, so changing this line's hours changes both. */
  bothShifts: boolean
}

export function toDriftIdofRow(e: IdofEntry): DriftIdofRow {
  return {
    id: e.id, idofNumber: e.idof_number ?? null, currentHours: Number(e.hours_per_day),
    hours: e.hours_per_day == null ? null : Number(e.hours_per_day),
    startDate: e.start_date ?? null, endDate: e.end_date ?? null,
    bothShifts: sumDs(e) > 0 && sumNs(e) > 0,
  }
}

/** The row in the shape the hours change compares against the database. */
export function toShownLine(r: DriftIdofRow): IdofHoursLine {
  return { id: r.id, hours: r.hours, start_date: r.startDate, end_date: r.endDate }
}

/**
 * "Update IDOFs" writes one shift at a time, so a signed record on two chosen shifts with different window lengths would keep only the
 * last one written. Returns the first item that asks a shared record for a different length than an earlier item did, else null.
 */
export function sharedIdofConflict<T extends { idofIds: string[]; newHours: number }>(items: T[]): T | null {
  const hoursById = new Map<string, number>()
  for (const item of items) {
    for (const id of item.idofIds) {
      if (hoursById.has(id) && hoursById.get(id) !== item.newHours) return item
      hoursById.set(id, item.newHours)
    }
  }
  return null
}

export interface DriftSummary {
  comparable: boolean // at least one shift has an explicit window AND ≥1 contributing IDOF rate
  anyDrift: boolean   // at least one shift drifts (explicit window != IDOF hours)
  inSync: boolean     // comparable AND no shift drifts
}

/**
 * Summarise a store's duty-window ↔ IDOF agreement. Shared by the detachment
 * profile and the Manpower row chips so the "in sync" / "drift" decision stays
 * identical everywhere. Pure: no DB / no server deps.
 */
export function driftSummary(det: DutyWindowInput, idofs: IdofEntry[], opts?: { date?: string }): DriftSummary {
  const win = expectedShiftWindows(det, idofs, opts)
  const comparable =
    (win.ds.source === 'explicit' && win.ds.idofRates.length > 0) ||
    (win.ns.source === 'explicit' && win.ns.idofRates.length > 0)
  const anyDrift = driftForShift(win.ds) || driftForShift(win.ns)
  return { comparable, anyDrift, inSync: comparable && !anyDrift }
}

/**
 * All drifting store-shifts across a set of branches — the shared core behind
 * the Manpower "Resolve all drift" banner (Phase 4) and the agency-wide drift
 * anomaly (Phase 5). A shift drifts when its EXPLICIT duty-window length
 * disagrees with the authorized IDOF hours (driftForShift). Pure: no DB / no
 * server deps, so both a server page and a server anomaly rule can call it.
 */
export function collectDriftingStores(
  branches: (DutyWindowInput & { id: string; name: string })[],
  idofsByDet: Map<string, IdofEntry[]>,
  opts?: { shifts?: ('ds' | 'ns')[]; date?: string },
): DriftingStore[] {
  const shifts = opts?.shifts ?? (['ds', 'ns'] as const)
  const out: DriftingStore[] = []
  for (const b of branches) {
    const idofs = idofsByDet.get(b.id) ?? []
    const win = expectedShiftWindows(b, idofs, { date: opts?.date })
    for (const shift of shifts) {
      const w = shift === 'ds' ? win.ds : win.ns
      if (!driftForShift(w)) continue
      out.push({
        detachmentId: b.id,
        name: b.name,
        shift,
        windowStart: shift === 'ds' ? b.duty_ds_start : b.duty_ns_start,
        windowHours: w.hours,
        idofHours: w.idofHours ?? 0, // driftForShift guarantees idofRates non-empty
        idofRates: w.idofRates,
        canReshapeWindow: w.idofRates.length === 1,
        idofRows: idofRowsForShift(idofs, shift, opts?.date).map(toDriftIdofRow),
      })
    }
  }
  return out
}
