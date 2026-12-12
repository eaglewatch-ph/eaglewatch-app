// lib/employees/resigning-guards-pure.ts
// Pure helpers of the Resigning Guards list (#2607): the live rule (same as resignation_filing_live in SQL), the last-day status, the paper mapping
// from the hard-copy projection, the "To check" flags, filters and sort. No Supabase, no clock (the page passes today).
import { RESIGNATION_TERMINAL_STATUSES } from '@/lib/employees/documents-pure'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

export type LastDayStatus = 'overdue' | 'today' | 'this_week' | 'upcoming'
export type PaperState = 'with_hr' | 'collected' | 'to_bring' | 'not_with_hr'

export type ResigningRow = {
  employeeId: string
  name: string
  guardCode: string | null
  siteId: string | null
  siteName: string
  saNames: string[]
  lastDay: string
  filedAt: string | null
  daysLeft: number
  status: LastDayStatus
  paper: PaperState
  paperBy: string | null
  /** The letter's projection rows (doc201_copy_rows), the target of the existing "Mark hard copy received" dialog. */
  copyRows: CopyStatusRow[]
  flag: string | null
  /** 'resigning' = a live filing (guard still employed); 'left' = left in the last 60 days, original not with HR. */
  section: 'resigning' | 'left'
}

export const NO_LABEL_FLAG = 'Letter filed but no Pending Resignation tag'
export const NOT_ACTIVE_FLAG = 'Not active after a return — re-save to confirm'

/** The SQL rule: a filing exists, the guard is not in a terminal status, and the filing's epoch is the employee's current one (missing row = 0). */
export function isFilingLive(rec: { filing_id: string | null; filing_epoch: number | null }, employeeStatus: string | null, currentEpoch: number | null): boolean {
  return !!rec.filing_id && !!employeeStatus && !RESIGNATION_TERMINAL_STATUSES.includes(employeeStatus) && rec.filing_epoch === (currentEpoch ?? 0)
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000)
}

export function lastDayStatus(lastDay: string, today: string): { daysLeft: number; status: LastDayStatus } {
  const daysLeft = daysBetween(today, lastDay)
  return { daysLeft, status: daysLeft < 0 ? 'overdue' : daysLeft === 0 ? 'today' : daysLeft <= 7 ? 'this_week' : 'upcoming' }
}

/** Paper from ONE projection row of the letter (doc201_copy_rows, lane 'current'); none = not with HR. */
export function paperFromCopyRow(row: Pick<CopyStatusRow, 'possession' | 'promise_kind' | 'collected_by_name'> | null | undefined): { paper: PaperState; by: string | null } {
  if (!row) return { paper: 'not_with_hr', by: null }
  if (row.possession === 'with_hr') return { paper: 'with_hr', by: null }
  if (row.possession === 'with_supervisor') return { paper: 'collected', by: row.collected_by_name?.trim() || null }
  if (row.promise_kind === 'will_submit') return { paper: 'to_bring', by: null }
  return { paper: 'not_with_hr', by: null }
}

export const PAPER_LABEL: Record<PaperState, string> = {
  with_hr: 'With HR', collected: 'Collected', to_bring: 'Guard to bring', not_with_hr: 'Not yet with HR',
}
export const STATUS_LABEL: Record<LastDayStatus, string> = {
  overdue: 'Last day passed', today: 'Last day today', this_week: 'Within 7 days', upcoming: 'Upcoming',
}

/** The read-only "To check" flag: a live filing with no open Pending Resignation tag, or a not-live letter of an active guard whose last day is still ahead. */
export function checkFlag(input: { live: boolean; hasOpenTag: boolean; employeeActive: boolean; lastDay: string; today: string }): string | null {
  if (input.live) return input.hasOpenTag ? null : NO_LABEL_FLAG
  if (input.employeeActive && input.lastDay >= input.today) return NOT_ACTIVE_FLAG
  return null
}

/** The site of someone who left: the exit episode's site, else the letter's filing-time site (legacy exits have no episode), else none. */
export function leftSiteId(episodeSiteId: string | null, filingSiteId: string | null): string | null {
  return episodeSiteId ?? filingSiteId ?? null
}

export type ResigningFilters = { siteId?: string | null; status?: LastDayStatus | null; paper?: PaperState | null; q?: string | null }

export function filterRows(rows: ResigningRow[], f: ResigningFilters): ResigningRow[] {
  const q = f.q?.trim().toLowerCase() ?? ''
  return rows.filter((r) => {
    if (f.siteId && (f.siteId === 'none' ? r.siteId !== null : r.siteId !== f.siteId)) return false
    if (f.status && r.status !== f.status) return false
    if (f.paper && r.paper !== f.paper) return false
    if (q && !`${r.name} ${r.guardCode ?? ''}`.toLowerCase().includes(q)) return false
    return true
  })
}

/**
 * The filters the "Left" section can answer to. A Left row is listed only because its original is NOT with HR, so "With HR" can never match
 * it: that one filter is not applied to Left (its name goes back so the section can say so) instead of emptying a list it was never meant to
 * filter. The Last day filter still applies: a Left row has a real status from the letter's date (mostly "passed", "within 7 days" or
 * "upcoming" for someone who left before the letter's last day), so it can match.
 */
export function leftFilters(f: ResigningFilters): { applied: ResigningFilters; ignored: string[] } {
  const ignored: string[] = []
  if (f.paper === 'with_hr') ignored.push('Original letter')
  return { applied: { ...f, paper: f.paper === 'with_hr' ? null : f.paper }, ignored }
}

/**
 * Why the "Left in the last 60 days" section reads empty because of one filter, or null when no single filter explains it.
 * `leftRows` are that section's rows BEFORE any filter. A Left row is admitted by exit date and an original letter that is not with HR (load-time rule);
 * its last day is NOT bound to the past (status comes from the letter's date), so only the rows themselves can say what a filter hides.
 * Null when the section was empty before filtering (no filter is to blame), when the filters leave someone, or when only the site / search filter
 * (or a combination) empties it.
 */
export function leftHiddenReason(leftRows: ResigningRow[], f: ResigningFilters): string | null {
  if (leftRows.length === 0 || filterRows(leftRows, f).length > 0) return null
  const reasons: string[] = []
  if (f.status && filterRows(leftRows, { status: f.status }).length === 0) {
    reasons.push(`The Last day filter "${STATUS_LABEL[f.status]}" matches nobody who left.`)
  }
  if (f.paper && filterRows(leftRows, { paper: f.paper }).length === 0) {
    reasons.push(f.paper === 'with_hr'
      ? 'The Original letter filter "With HR" matches nobody who left: they are listed only because their original is not with HR.'
      : `The Original letter filter "${PAPER_LABEL[f.paper]}" matches nobody who left.`)
  }
  return reasons.length > 0 ? reasons.join(' ') : null
}

/** Last working day first (earliest), then name, then employee id (a unique tiebreak). */
export function sortRows(rows: ResigningRow[]): ResigningRow[] {
  return [...rows].sort((a, b) => a.lastDay.localeCompare(b.lastDay) || a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId))
}
