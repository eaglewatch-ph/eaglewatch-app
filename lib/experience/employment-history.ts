// lib/experience/employment-history.ts
// Guard-facing employment history — one entry per guard code ("employment" in
// all UI copy, per owner ruling 2026-09-01; each guard code is a separate
// employment). Pure + client-safe: no server imports, mirrors intervals.ts.
//
// Rules (spec docs/superpowers/specs/2026-09-01-guard-employment-history-design.md):
//  • back-outs (never reported for duty) are excluded from the list AND the
//    total, matching v_guard_experience_days (migration 20260813150000);
//  • totalDays is computed ONLY when every listed employment is dated —
//    a partial total must never understate real service;
//  • overlapping records interval-merge so they can't double-count.
import { mergeIntervals, daysBetween, sumMergedDays } from './intervals'
import { fmtDate } from './format'
import { isNeverStartedExit } from './constants'

export type EmploymentEpisodeInput = {
  guardCode: string | null
  startDate: string | null   // YYYY-MM-DD
  endDate: string | null
  exitReason: string | null  // null = current (open) employment
  source: string
}

export type EmploymentRow = {
  guardCode: string | null
  startDate: string | null
  endDate: string | null     // null on the open employment
  isCurrent: boolean
}

export type EmploymentHistory = {
  /** Current first, then dated priors by start desc, undated markers last. */
  employments: EmploymentRow[]
  /** Interval-merged EW days across all listed employments; null unless allDated. */
  totalDays: number | null
  allDated: boolean
  hasPrior: boolean
}

/** "8 yr 1 mo" from a day count (DAYS-based; used for the combined total). */
export function formatDaysYrMo(days: number): string {
  const years = Math.floor(days / 365.25)
  const months = Math.floor((days - years * 365.25) / 30.44)
  if (years === 0 && months === 0) return 'less than 1 mo'
  if (years === 0) return `${months} mo`
  return months ? `${years} yr ${months} mo` : `${years} yr`
}

/** Calendar-month span label for one employment (same math as the portal card's
 *  tenureFrom, so per-employment figures agree with the Tenure headline). */
export function spanMonthsLabel(start: string, end: string): string {
  const s = new Date(start + 'T12:00:00Z')
  const e = new Date(end + 'T12:00:00Z')
  let months = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth())
  if (e.getUTCDate() < s.getUTCDate()) months -= 1
  if (months < 1) return 'less than 1 mo'
  if (months < 12) return `${months} mo`
  const y = Math.floor(months / 12), m = months % 12
  return m ? `${y} yr ${m} mo` : `${y} yr`
}

/** One-line note on the non-current employments (the Years of Service card).
 *  Each code is named once; a total is shown only when every prior is dated. */
export function priorEmploymentNote(employments: EmploymentRow[]): string {
  const priors = employments.filter(e => !e.isCurrent)
  const codes = [...new Set(priors.map(e => e.guardCode ?? '—'))]
  const isDated = (e: EmploymentRow) => Boolean(e.startDate && e.endDate)

  if (priors.every(isDated)) {
    // Interval-merge before summing (same as buildEmploymentHistory's
    // totalDays) — priors can overlap and must not be double-counted.
    const days = sumMergedDays(priors.map(e => ({ start: e.startDate!, end: e.endDate! })))
    return `+ ${formatDaysYrMo(days)} under ${codes.join(', ')}`
  }
  if (!priors.some(isDated)) {
    return `+ earlier employment under ${codes.join(', ')} — dates not yet on file`
  }
  // Mixed: each code's known periods, and no total (a partial one would
  // understate service).
  const groups = codes.map(code => {
    const rows = priors.filter(e => (e.guardCode ?? '—') === code)
    const periods = rows.filter(isDated).map(e => `${fmtDate(e.startDate)} – ${fmtDate(e.endDate)}`)
    if (periods.length === 0) return `${code} (dates not yet on file)`
    if (periods.length < rows.length) periods.push('other dates not yet on file')
    return `${code} (${periods.join('; ')})`
  })
  return `+ earlier employment under ${groups.join(', ')}`
}

export function buildEmploymentHistory(
  episodes: EmploymentEpisodeInput[],
  todayPht: string,
): EmploymentHistory {
  const kept = episodes.filter(ep => !isNeverStartedExit(ep.exitReason))

  const rows: EmploymentRow[] = kept.map(ep => ({
    guardCode: ep.guardCode,
    startDate: ep.startDate,
    endDate: ep.endDate,
    isCurrent: ep.exitReason === null,
  }))

  rows.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    if (a.startDate === null) return b.startDate === null ? 0 : 1  // undated last
    if (b.startDate === null) return -1
    return a.startDate < b.startDate ? 1 : a.startDate > b.startDate ? -1 : 0
  })

  // Dated = has a start, and (if closed) an end. Open employments clock to today.
  const allDated = rows.every(r => r.startDate !== null && (r.isCurrent || r.endDate !== null))

  let totalDays: number | null = null
  if (allDated && rows.length > 0) {
    const intervals = rows.map(r => ({ start: r.startDate!, end: r.isCurrent ? todayPht : r.endDate! }))
    totalDays = mergeIntervals(intervals).reduce((sum, iv) => sum + daysBetween(iv.start, iv.end), 0)
  }

  return { employments: rows, totalDays, allDated, hasPrior: rows.length > 1 }
}
