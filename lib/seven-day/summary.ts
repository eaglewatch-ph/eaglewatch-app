// The 7th-Day Duty monthly summary's counting. Pure and client-safe: the loader builds the cases and the screen counts them with these same
// functions, so a count and the list it opens cannot disagree.
//
// A CASE is one submission (one reason from the SA, however many days it covers) or, for days with no submission yet, one streak (guard +
// streak start). Void days are never counted. A case is counted in the month of its days: a streak across a month end shows in both months,
// each with only that month's days (the loader reads one month of days).
import { addMonthsPHT, formatDatePHT } from '@/lib/datetime/pht'
import { REASON_PRESETS, REASON_PRESET_LABELS, asksForReliever, type ReasonPreset } from './presets'
import type { SevenDayStatus } from './types'

export type SummaryOutcome = Exclude<SevenDayStatus, 'void'> | 'mixed'

export const SUMMARY_OUTCOME_LABELS: Record<SummaryOutcome, string> = {
  pending_sa: 'No reason yet (pending SA)',
  for_approval: 'For approval',
  returned: 'Returned',
  approved: 'Approved',
  rejected: 'Rejected',
  mixed: 'Mixed',
}
const OUTCOME_ORDER: readonly SummaryOutcome[] = ['pending_sa', 'for_approval', 'returned', 'approved', 'rejected', 'mixed']

/** One 7th-or-later duty day, as read. */
export type SummaryDuty = {
  id: string
  guardId: string
  guardName: string
  guardCode: string | null
  workDate: string
  streakStart: string
  status: SevenDayStatus
  submissionId: string | null
  reason: ReasonPreset | null
  /** "Did you ask for a reliever?"; null = no answer recorded. */
  relieverAsked: boolean | null
  siteId: string
  siteName: string
  /** False when the site is closed or has no row. */
  siteOpen: boolean
}

export type SummaryRef = { id: string; name: string }
export type SummarySite = SummaryRef & { open: boolean }

export type SummaryCase = {
  key: string
  /** The case's first day in the month: what the "open case" link points at. */
  dutyId: string
  /** Tells guards with the same name apart. */
  guardId: string
  guardName: string
  guardCode: string | null
  dates: string[]
  sites: SummarySite[]
  /** The current SAs of the case's sites; holds NO_SA when one of the sites has none. */
  sas: SummaryRef[]
  reason: ReasonPreset | null
  relieverAsked: boolean | null
  outcome: SummaryOutcome
}

export const NO_SA: SummaryRef = { id: 'none', name: 'No SA assigned' }
/** The name of a day's site that has no row any more (merged away). */
export const REMOVED_SITE = '(removed site)'
/** A site is listed as short of relievers from this many such cases in the month. */
const SHORT_SITE_CASES = 2

export function buildSummaryCases(duties: readonly SummaryDuty[], sasBySite: ReadonlyMap<string, readonly SummaryRef[]>): SummaryCase[] {
  const groups = new Map<string, SummaryDuty[]>()
  for (const d of duties) {
    if (d.status === 'void') continue
    const key = d.submissionId ? `sub:${d.submissionId}` : `streak:${d.guardId}:${d.streakStart}`
    const list = groups.get(key)
    if (list) list.push(d)
    else groups.set(key, [d])
  }
  const cases = [...groups].map(([key, list]): SummaryCase => {
    const days = [...list].sort((a, b) => a.workDate.localeCompare(b.workDate))
    const first = days[0]
    const sites = new Map(days.map((d) => [d.siteId, { id: d.siteId, name: d.siteName, open: d.siteOpen }]))
    const sas = new Map<string, SummaryRef>()
    for (const siteId of sites.keys()) {
      const assigned = sasBySite.get(siteId)
      for (const sa of assigned?.length ? assigned : [NO_SA]) sas.set(sa.id, sa)
    }
    return {
      key,
      dutyId: first.id,
      guardId: first.guardId,
      guardName: first.guardName,
      guardCode: first.guardCode,
      dates: days.map((d) => d.workDate),
      sites: [...sites.values()],
      sas: [...sas.values()],
      reason: first.reason,
      relieverAsked: first.relieverAsked,
      outcome: days.every((d) => d.status === first.status) ? (first.status as SummaryOutcome) : 'mixed',
    }
  })
  return cases.sort((a, b) => a.dates[0].localeCompare(b.dates[0]) || a.guardName.localeCompare(b.guardName) || a.key.localeCompare(b.key))
}

export type SummaryBucket = { key: string; label: string; cases: SummaryCase[] }

export type SevenDaySummaryCounts = {
  total: number
  /** Every outcome, zeros included; they sum to `total`. */
  decision: SummaryBucket[]
  /** Every reason preset plus "No reason yet", zeros included. */
  reason: SummaryBucket[]
  /** Only the cases whose reason asks "Did you ask for a reliever?": yes, no, no answer recorded, zeros included. */
  asked: SummaryBucket[]
  /** Most cases first. A case at two sites is in both, so these can sum to more than `total`. */
  site: SummaryBucket[]
  sa: SummaryBucket[]
  /** Sites with repeated "no reliever available" cases, most first; `guards` = distinct guards in them. */
  relievers: (SummaryBucket & { guards: number; open: boolean; asked: number; notAsked: number; noAnswer: number })[]
}

const ASKED_BUCKETS = [
  { key: 'yes', label: 'Yes', answer: true },
  { key: 'no', label: 'No', answer: false },
  { key: 'none', label: 'No answer recorded', answer: null },
] as const

function byRef(cases: readonly SummaryCase[], refs: (c: SummaryCase) => SummaryRef[]): SummaryBucket[] {
  const buckets = new Map<string, SummaryBucket>()
  for (const c of cases) {
    for (const ref of refs(c)) {
      const b = buckets.get(ref.id)
      if (b) b.cases.push(c)
      else buckets.set(ref.id, { key: ref.id, label: ref.name, cases: [c] })
    }
  }
  return [...buckets.values()].sort((a, b) => b.cases.length - a.cases.length || a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
}

export function summarizeSevenDay(cases: readonly SummaryCase[]): SevenDaySummaryCounts {
  const openSites = new Set(cases.flatMap((c) => c.sites.filter((s) => s.open).map((s) => s.id)))
  const asking = cases.filter((c) => c.reason !== null && asksForReliever(c.reason))
  const answered = (list: readonly SummaryCase[], answer: boolean | null) => list.filter((c) => c.relieverAsked === answer)
  return {
    total: cases.length,
    decision: OUTCOME_ORDER.map((o) => ({ key: o, label: SUMMARY_OUTCOME_LABELS[o], cases: cases.filter((c) => c.outcome === o) })),
    reason: [
      ...REASON_PRESETS.map((p) => ({ key: p, label: REASON_PRESET_LABELS[p], cases: cases.filter((c) => c.reason === p) })),
      { key: 'none', label: 'No reason yet', cases: cases.filter((c) => c.reason === null) },
    ],
    asked: ASKED_BUCKETS.map(({ key, label, answer }) => ({ key, label, cases: answered(asking, answer) })),
    site: byRef(cases, (c) => c.sites),
    sa: byRef(cases, (c) => c.sas),
    relievers: byRef(cases.filter((c) => c.reason === 'no_reliever'), (c) => c.sites)
      .filter((b) => b.cases.length >= SHORT_SITE_CASES)
      .map((b) => ({
        ...b,
        guards: new Set(b.cases.map((c) => c.guardId)).size,
        open: openSites.has(b.key),
        asked: answered(b.cases, true).length,
        notAsked: answered(b.cases, false).length,
        noAnswer: answered(b.cases, null).length,
      })),
  }
}

/** The month before the picked one, as the loader read it. 'none' = no earlier month is offered; 'failed' = its read failed (never a zero). */
export type PreviousMonth =
  | { state: 'none' }
  | { state: 'failed'; month: string }
  | { state: 'loaded'; month: string; cases: SummaryCase[] }

/** `previous` = the same row's cases in the month before; null when there is nothing to compare with. */
export type ComparedBucket = SummaryBucket & { previous: number | null }

export type SevenDayComparison = {
  total: number
  previousTotal: number | null
  decision: ComparedBucket[]
  reason: ComparedBucket[]
  asked: ComparedBucket[]
  /** After the rows with cases: those that had cases the month before and none now, most first. */
  site: ComparedBucket[]
  sa: ComparedBucket[]
  relievers: (SevenDaySummaryCounts['relievers'][number] & { previous: number | null })[]
}

/** The month's rows with the month before beside each, matched on the bucket key (the month's own label wins). */
export function compareSevenDay(now: SevenDaySummaryCounts, before: SevenDaySummaryCounts | null): SevenDayComparison {
  const compare = (rows: SummaryBucket[], earlier: SummaryBucket[] | undefined): ComparedBucket[] => {
    if (!earlier) return rows.map((b) => ({ ...b, previous: null }))
    const was = new Map(earlier.map((b) => [b.key, b.cases.length]))
    const here = new Set(rows.map((b) => b.key))
    // `earlier` is already most cases first.
    const gone = earlier.filter((b) => !here.has(b.key) && b.cases.length > 0)
    return [
      ...rows.map((b) => ({ ...b, previous: was.get(b.key) ?? 0 })),
      ...gone.map((b) => ({ key: b.key, label: b.label, cases: [], previous: b.cases.length })),
    ]
  }
  // Every "no reliever" case of the site the month before, not only of a site that was listed then: one is 1, not 0.
  const shortBefore = (siteId: string) => before?.site.find((b) => b.key === siteId)?.cases.filter((c) => c.reason === 'no_reliever').length ?? 0
  return {
    total: now.total,
    previousTotal: before?.total ?? null,
    decision: compare(now.decision, before?.decision),
    reason: compare(now.reason, before?.reason),
    asked: compare(now.asked, before?.asked),
    site: compare(now.site, before?.site),
    sa: compare(now.sa, before?.sa),
    relievers: now.relievers.map((b) => ({ ...b, previous: before ? shortBefore(b.key) : null })),
  }
}

/** The change since the month before, in words: never by colour alone, and neither direction is good or bad. */
export function changeText(cases: number, previous: number): string {
  if (cases === previous) return 'same'
  return cases > previous ? `up ${cases - previous}` : `down ${previous - cases}`
}

const midMonth = (month: string) => new Date(`${month}-01T12:00:00Z`)
/** "December 2026" */
export const longMonth = (month: string) => midMonth(month).toLocaleDateString('en-PH', { month: 'long', year: 'numeric', timeZone: 'UTC' })
/** "December" */
export const monthName = (month: string) => midMonth(month).toLocaleDateString('en-PH', { month: 'long', timeZone: 'UTC' })
/** "Dec" */
export const shortMonth = (month: string) => midMonth(month).toLocaleDateString('en-PH', { month: 'short', timeZone: 'UTC' })

/** What the reader must know about the comparison. The screen and the Excel file say the same things. */
export function comparisonNotes(input: { month: string; currentMonth: string; floor: string | null; previous: PreviousMonth }): string[] {
  const { month, currentMonth, floor, previous } = input
  if (previous.state === 'none') return ['There is no earlier month to compare with.']
  if (previous.state === 'failed') return [`${longMonth(previous.month)} could not be loaded, so there is no comparison.`]
  const current = month === currentMonth
  // The date counting started, when that leaves the month before only partly counted.
  const startedOn = floor && previous.month === floor.slice(0, 7) && floor.slice(8, 10) !== '01' ? formatDatePHT(floor) : null
  if (current && startedOn) return [`${longMonth(month)} is not over yet, and counting started on ${startedOn}, so neither month is complete.`]
  if (current) return [`${longMonth(month)} is not over yet, so it is compared with the whole of ${longMonth(previous.month)}.`]
  return startedOn ? [`Counting started on ${startedOn}, so ${longMonth(previous.month)} is not complete.`] : []
}

/** A share of all cases as shown: a small non-zero share never reads as 0%, and less than every case never reads as 100%. */
export function shareText(count: number, total: number): string {
  if (!total || !count) return '0%'
  const pct = (count / total) * 100
  if (pct > 99 && count < total) return '>99%'
  return pct < 1 ? '<1%' : `${Math.round(pct)}%`
}

/** The months ("YYYY-MM") that can be picked, newest first: from the month of the feature's floor date to the current PHT month. */
export function summaryMonths(floor: string | null, today: string): string[] {
  const current = today.slice(0, 7)
  const first = floor && floor.slice(0, 7) < current ? floor.slice(0, 7) : current
  const months: string[] = []
  for (let m = current; m >= first; m = addMonthsPHT(`${m}-01`, -1).slice(0, 7)) months.push(m)
  return months
}
