// Small pure helpers shared by the 7th-Day Duty tab's components.
import type { StatusTone } from '@/components/ui/status-chip'
import { REASON_PRESET_LABELS } from '@/lib/seven-day/presets'
import type { ReasonPreset, SevenDayAdvanceStatus, SevenDayClientKind, SevenDayDay, SevenDayGroup, SevenDayStatus, SevenDaySubmission } from '@/lib/seven-day/types'

export const CLIENT_LABELS: Record<SevenDayClientKind, string> = { mcdonalds: "McDonald's", 'planet-sports': 'Planet Sports' }

/** The sections of the queue, in the order they are listed (Void sits behind a toggle). */
export const SECTION_ORDER: readonly SevenDayStatus[] = ['pending_sa', 'for_approval', 'returned', 'approved', 'rejected', 'void']

/** The statuses of the Filed tab (a case that has its reason). Void sits behind its own switch. */
export const FILED_STATUSES: readonly SevenDayStatus[] = ['for_approval', 'approved', 'rejected']

export const SECTION_TITLES: Record<SevenDayStatus, string> = {
  pending_sa: 'Pending SA',
  for_approval: 'For approval',
  returned: 'Returned',
  approved: 'Approved',
  rejected: 'Rejected',
  void: 'Void',
}

export const STATUS_TONE: Record<SevenDayStatus, StatusTone> = {
  pending_sa: 'warning',
  for_approval: 'info',
  returned: 'warning',
  approved: 'success',
  rejected: 'danger',
  void: 'neutral',
}

/** One group may select at most this many days in a single write (the server refuses more). */
export const MAX_DAYS_PER_WRITE = 100

/** The key under which the old Non-Compliance menu stored reasons and approvals for a 7th-day row (deviation_actions.deviation_key). */
export const legacyKeyFor = (guardId: string, workDate: string): string => `seven_day:${guardId}:${workDate}`

/** True when the current justification (of a day or an advance request) is the viewer's own: they may not decide it (the database says P0403).
 *  The database's flag compares the person, so a second linked login counts; the login comparison only covers the minutes before the migration is live. */
export function isOwnSubmission(row: { current_submission: SevenDaySubmission | null }, viewerId: string): boolean {
  const s = row.current_submission
  return !!s && (s.viewer_is_submitter ?? s.submitted_by_login === viewerId)
}

/** True when the viewer made the day's current decision: they may not reopen it (another approver must). Same rule and fallback as above. */
export function isOwnDecision(day: SevenDayDay, viewerId: string): boolean {
  const x = day.current_decision
  return !!x && (x.viewer_is_decider ?? x.decided_by_login === viewerId)
}

export type ReasonDraft = { preset: ReasonPreset | ''; text: string; asked: boolean | null }

/** What a justification form starts with: a reason already given, else empty. A picked reason with nothing typed is stored as its label: the
 *  form's text box starts empty then. */
export function draftFrom(s: SevenDaySubmission | null): ReasonDraft {
  return s
    ? { preset: s.reason_preset, text: s.reason_text === REASON_PRESET_LABELS[s.reason_preset] ? '' : s.reason_text, asked: s.reliever_asked ?? null }
    : { preset: '', text: '', asked: null }
}

/** "Last, First" when both are known, else the full name, else a dash. */
export function guardLabel(g: { guard_last_name?: string | null; guard_first_name?: string | null; guard_full_name: string | null }): string {
  if (g.guard_last_name && g.guard_first_name) return `${g.guard_last_name}, ${g.guard_first_name}`
  return g.guard_full_name || '—'
}

/** What a finished write tells the queue, so it can paint the new status and version before the page re-reads (h22). */
export type WriteDone =
  /** `filing` = a reason was just filed: the reason and decision on screen are the old ones and must not stand under the new status. */
  | { kind: 'days'; rows: { id: string; status: SevenDayStatus; version: number; day?: SevenDayDay | null }[]; filing?: boolean }
  | { kind: 'advance'; row: { id: string; status: SevenDayAdvanceStatus; version: number }; guardId: string }

export const ADVANCE_STATUS_LABELS: Record<SevenDayAdvanceStatus, string> = {
  for_approval: 'For approval',
  returned: 'Returned',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  used: 'Used',
}
