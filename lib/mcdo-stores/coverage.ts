// Guard posting / on-shift evidence per McDo detachment, for the Reconcile page (pure part; the reads live in
// coverage-load.ts so the client can import this file). This is EVIDENCE for reconciling, not a staffing verdict
// (that is getCoverageForDetachments' job and sub-detachments get none).
//
// Two figures side by side, answering different questions:
//   posted  = guards/supervisors whose detachment_id is this detachment and whose stored status is in
//             EMPLOYEE_ON_DUTY_COUNTED_STATUSES (the headcount assigned to the post; overdue/AWOL movements are not
//             netted out here).
//   onShift = guards whose LAST start/end sound-off is a Start at this detachment, filed less than 24 h before
//             `nowIso` (same open-Start rule as the SA "On duty now" pill, lib/sa-payroll/on-duty-now.ts, applied to
//             guard_soundoffs). Overnight shifts carry over from yesterday. lib/soundoff/duty-state.ts' daily
//             reducer is deliberately NOT used: it answers "reported today", not "on shift now".
import { phtDateOf } from '@/lib/datetime/pht'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

/** How far back "Last sound-off" looks when nobody is on shift (PHT days; same window as the duplicate-stores drill). */
export const LAST_SOUNDOFF_WINDOW_DAYS = 60
/** Posted-guard names kept per detachment for the hover text (the count is always the real one). */
export const POSTED_NAMES_CAP = 12
/** A Start older than this is no longer "on shift now" (matches the SA on-duty-now window). */
export const ON_SHIFT_MAX_AGE_MS = 24 * 3600 * 1000

export type GuardCoverage = {
  posted: number
  postedNames: string[]
  onShift: number
  /** PHT date (YYYY-MM-DD) of the latest sound-off in the window; only looked up when nobody is on shift. */
  lastSoundoffDate: string | null
  /** The guard reads failed: every figure is unknown, never zero. */
  unavailable?: boolean
}

export const UNAVAILABLE_COVERAGE: GuardCoverage = { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null, unavailable: true }

export type PostedEmployee = { detachment_id: string | null; full_name: string | null }
export type ShiftSoundoff = {
  guard_id: string; detachment_id: string; type: string; submitted_at: string
  /** Row id: the tiebreak when two sound-offs carry the same `submitted_at` (never DB order). */
  id?: string
}

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
export function isActiveDetachmentStatus(status: string): boolean {
  return ACTIVE.has(status)
}

/** PURE: the detachment each guard is on shift at now (their last start/end is a Start under 24 h old), keyed by guard. */
export function pickOnShift(soundoffs: ShiftSoundoff[], nowIso: string): Map<string, ShiftSoundoff> {
  const nowMs = Date.parse(nowIso)
  const asc = soundoffs
    .filter((s) => (s.type === 'start' || s.type === 'end') && Date.parse(s.submitted_at) <= nowMs)
    .sort((a, b) => (a.submitted_at < b.submitted_at ? -1 : a.submitted_at > b.submitted_at ? 1 : (a.id ?? '') < (b.id ?? '') ? -1 : (a.id ?? '') > (b.id ?? '') ? 1 : 0))
  const last = new Map<string, ShiftSoundoff>()
  for (const s of asc) last.set(s.guard_id, s) // the latest start/end per guard wins
  const out = new Map<string, ShiftSoundoff>()
  for (const [guard, s] of last) {
    if (s.type === 'start' && nowMs - Date.parse(s.submitted_at) < ON_SHIFT_MAX_AGE_MS) out.set(guard, s)
  }
  return out
}

/** PURE: per-detachment posted / on-shift-now tally. `windowSoundoffs` = live sound-offs filed in the last 24 h for these detachments. */
export function tallyCoverage(
  detachmentIds: string[],
  posted: PostedEmployee[],
  windowSoundoffs: ShiftSoundoff[],
  nowIso: string,
): Map<string, GuardCoverage> {
  const out = new Map<string, GuardCoverage>()
  for (const id of detachmentIds) out.set(id, { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null })
  for (const e of posted) {
    const c = e.detachment_id ? out.get(e.detachment_id) : undefined
    if (!c) continue
    c.posted++
    if (e.full_name) c.postedNames.push(e.full_name)
  }
  for (const c of out.values()) {
    c.postedNames.sort((a, b) => a.localeCompare(b))
    if (c.postedNames.length > POSTED_NAMES_CAP) c.postedNames.length = POSTED_NAMES_CAP
  }
  for (const s of pickOnShift(windowSoundoffs, nowIso).values()) {
    const c = out.get(s.detachment_id)
    if (c) c.onShift++
  }
  return out
}

/** A last-sound-off lookup is only worth a query for a detachment nobody is on shift at that is either live or still has guards posted. */
export function needsSoundoffLookback(status: string, coverage: GuardCoverage): boolean {
  return !coverage.unavailable && coverage.onShift === 0 && (isActiveDetachmentStatus(status) || coverage.posted > 0)
}

/** PURE: fold the latest-sound-off instants (ISO, by detachment) into the tally as PHT dates; ignored where somebody is on shift. */
export function applyLastSoundoffs(coverage: Map<string, GuardCoverage>, lastIsoByDet: Map<string, string>): void {
  for (const [id, iso] of lastIsoByDet) {
    const c = coverage.get(id)
    if (c && c.onShift === 0) c.lastSoundoffDate = phtDateOf(iso)
  }
}

export type CoverageTone = 'none' | 'posted_idle' | 'on_shift' | 'unknown'

/** none = nobody posted (red), on_shift = somebody on shift now (green), posted_idle = guards posted but nobody on shift (amber), unknown = reads failed. */
export function coverageTone(c: GuardCoverage): CoverageTone {
  if (c.unavailable) return 'unknown'
  if (c.onShift > 0) return 'on_shift'
  return c.posted > 0 ? 'posted_idle' : 'none'
}
