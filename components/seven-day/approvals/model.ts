// What 7th-Day Approvals shows under its filters. Pure: the totals, the SA table, the lists, the bulk bar and its confirm are all built from
// these, so a number and the list it opens cannot disagree.
import { guardLabel, isOwnSubmission, MAX_DAYS_PER_WRITE } from '@/components/seven-day/helpers'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { APPROVAL_CLIENTS } from '@/lib/seven-day/approvals'
import { reasonsOf, waitingSinceOf, type CaseStatus, type OverviewCase } from '@/lib/seven-day/overview'
import { reasonWords } from '@/lib/seven-day/presets'
import type { SummaryRef } from '@/lib/seven-day/summary'
import { SEVEN_DAY_MAX_BULK_CASES, type SevenDayClientKind, type SevenDayDay, type SevenDayGroup } from '@/lib/seven-day/types'

export type ApprovalView = CaseStatus

export const VIEW_LABELS: Record<ApprovalView, string> = {
  for_approval: 'Waiting',
  pending_sa: 'No reason',
  returned: 'Returned',
  approved: 'Approved',
  rejected: 'Rejected',
}
const VIEWS = Object.keys(VIEW_LABELS) as ApprovalView[]

export type ApprovalFilters = { sa: string; client: SevenDayClientKind | ''; q: string; view: ApprovalView }

/** The filters an URL asks for; anything unknown means "all" / the waiting view. (An unknown `sa` is dropped later, against the SAs on the page.) */
export function readFilters(p: { get: (key: string) => string | null }): ApprovalFilters {
  return {
    sa: p.get('sa') ?? '',
    client: APPROVAL_CLIENTS.find((c) => c === p.get('client')) ?? '',
    q: p.get('q') ?? '',
    view: VIEWS.find((v) => v === p.get('view')) ?? 'for_approval',
  }
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export function matchesGuard(filters: ApprovalFilters, client: SevenDayClientKind, texts: (string | null)[]): boolean {
  const needle = filters.q.trim().toLowerCase()
  return (!filters.client || client === filters.client) && (!needle || texts.some((t) => t?.toLowerCase().includes(needle)))
}

/** Under an SA filter a case is its days at that SA's sites; a case with none drops out. `sas` still names every SA of the case. */
export function casesAtSa(cases: readonly OverviewCase[], sa: string): OverviewCase[] {
  if (!sa) return [...cases]
  return cases.flatMap((c) => {
    const days = c.days.filter((d) => d.sas.some((s) => s.id === sa))
    return days.length ? [{ ...c, days, reasons: reasonsOf(days), dutyId: days[0].id }] : []
  })
}

/** `sa` null = not grouped (the SA names could not be read). */
export type SaGroup<T> = { sa: SummaryRef | null; items: T[] }

/**
 * Most cases first, or (`seen`) in the order the items meet them; the items keep their order. A case of two SAs is under each, unless one SA
 * is filtered to.
 */
export function groupBySa<T>(items: readonly T[], sasOf: (item: T) => readonly SummaryRef[], filtered: string, grouped: boolean, order: 'most' | 'seen' = 'most'): SaGroup<T>[] {
  if (!grouped) return items.length ? [{ sa: null, items: [...items] }] : []
  const groups = new Map<string, { sa: SummaryRef; items: T[] }>()
  for (const item of items) {
    for (const sa of sasOf(item)) {
      if (filtered && sa.id !== filtered) continue
      const group = groups.get(sa.id)
      if (group) group.items.push(item)
      else groups.set(sa.id, { sa, items: [item] })
    }
  }
  if (order === 'seen') return [...groups.values()]
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.sa.name.localeCompare(b.sa.name) || a.sa.id.localeCompare(b.sa.id))
}

/** One case of the waiting list, with the days its row, tick and buttons use. */
export type WaitingRow = {
  /** Shared by the rows of one case under two SAs. */
  caseKey: string
  group: SevenDayGroup
  days: SevenDayDay[]
  sas: SummaryRef[]
  waitingSince: string | null
}

export const groupCaseKey = (g: SevenDayGroup): string => `${g.client_kind}:${g.guard_id}:${g.streak_start}:for_approval`

/** Longest wait first. `cases` come from waitingCases over the same groups; a case day is joined back to the group's day by id. */
export function waitingRows(cases: readonly OverviewCase[], groups: ReadonlyMap<string, SevenDayGroup>): WaitingRow[] {
  return cases
    .flatMap((c) => {
      const group = groups.get(c.key)
      if (!group) return []
      const wanted = new Set(c.days.map((d) => d.id))
      const days = group.days.filter((d) => wanted.has(d.id)).sort((a, b) => a.work_date.localeCompare(b.work_date))
      const waitingSince = waitingSinceOf(c.days)
      const sortAt = Date.parse(waitingSince ?? c.days[0].workDate)
      return [{ row: { caseKey: c.key, group, days, sas: c.sas, waitingSince }, sortAt, name: c.guardName }]
    })
    .sort((a, b) => a.sortAt - b.sortAt || a.name.localeCompare(b.name) || a.row.caseKey.localeCompare(b.row.caseKey))
    .map((x) => x.row)
}

export function waitedText(since: string, today: string): string {
  const days = diffDaysPHT(phtDateOf(since), today)
  return days <= 0 ? 'since today' : plural(days, 'day')
}

export type ReasonLine = { id: string; text: string; dayLabel: string }

/** Each distinct reason among the days, labelled by the day numbers it covers. */
export function reasonLines(days: readonly SevenDayDay[]): ReasonLine[] {
  const found = new Map<string, { text: string; numbers: number[] }>()
  for (const d of days) {
    const s = d.current_submission
    if (!s) continue
    const hit = found.get(s.id)
    if (hit) hit.numbers.push(d.day_number)
    else found.set(s.id, { text: reasonWords(s.reason_preset, s.reason_text), numbers: [d.day_number] })
  }
  return [...found].map(([id, r]) => ({ id, text: r.text, dayLabel: `${r.numbers.length === 1 ? 'day' : 'days'} ${r.numbers.join(', ')}` }))
}

export const filedBy = (days: readonly SevenDayDay[]): string =>
  [...new Set(days.flatMap((d) => (d.current_submission ? [d.current_submission.submitted_by_name ?? '—'] : [])))].join(', ') || '—'

export const siteNames = (days: readonly SevenDayDay[]): string => [...new Set(days.map((d) => d.detachment_name ?? '—'))].join(', ')

/** Nobody decides their own submission. */
export const decidableDays = (days: readonly SevenDayDay[], viewerId: string): SevenDayDay[] => days.filter((d) => !isOwnSubmission(d, viewerId))

/** Ticked days: dutyId → the version shown when ticked, so a day that changed since is no longer ticked. */
export type Ticks = ReadonlyMap<string, number>

export const tickedDays = (days: readonly SevenDayDay[], ticks: Ticks): SevenDayDay[] => days.filter((d) => ticks.get(d.id) === d.version)

export type BulkItem = { caseKey: string; guardName: string; client: SevenDayClientKind; days: SevenDayDay[] }

/**
 * What a bulk approve would send: per visible case, the days ticked at their current version, for approval and not the viewer's own.
 * `rows` are the rows on screen; a case shown twice counts once. `excluded` = cases with "Choose days" open.
 */
export function selectedCases(rows: readonly WaitingRow[], ticks: Ticks, viewerId: string, excluded: ReadonlySet<string>): BulkItem[] {
  const items = new Map<string, BulkItem>()
  for (const row of rows) {
    if (items.has(row.caseKey) || excluded.has(row.caseKey) || row.days.length > MAX_DAYS_PER_WRITE) continue
    const days = tickedDays(decidableDays(row.days, viewerId), ticks).filter((d) => d.status === 'for_approval')
    if (days.length) items.set(row.caseKey, { caseKey: row.caseKey, guardName: guardLabel(row.group), client: row.group.client_kind, days })
  }
  return [...items.values()]
}

export type SaTick = {
  state: boolean | 'indeterminate'
  /** What a click ticks, in the order shown. Empty = the click unticks `days`. */
  add: SevenDayDay[]
  /** Every day of this SA that can be ticked. */
  days: SevenDayDay[]
  /** The bulk limit is reached and leaves cases of this SA unticked. */
  limited: boolean
}

/**
 * An SA heading's "Tick all". `rows` are that SA's rows on screen, `selection` everything ticked on screen (it counts
 * against the limit). Null = fewer than two cases there can be ticked.
 */
export function saTick(rows: readonly WaitingRow[], selection: readonly BulkItem[], ticks: Ticks, viewerId: string, excluded: ReadonlySet<string>): SaTick | null {
  const cases = rows.flatMap((row) => {
    if (excluded.has(row.caseKey) || row.days.length > MAX_DAYS_PER_WRITE) return []
    const days = decidableDays(row.days, viewerId)
    return days.length ? [{ caseKey: row.caseKey, days }] : []
  })
  if (cases.length < 2) return null
  const taken = new Set(selection.map((item) => item.caseKey))
  const limited = taken.size >= SEVEN_DAY_MAX_BULK_CASES && cases.some((c) => !taken.has(c.caseKey))
  const add: SevenDayDay[] = []
  for (const c of cases) {
    const missing = c.days.filter((d) => ticks.get(d.id) !== d.version)
    if (!missing.length) continue
    // A case already partly ticked is already in the count.
    if (!taken.has(c.caseKey)) {
      if (taken.size >= SEVEN_DAY_MAX_BULK_CASES) continue
      taken.add(c.caseKey)
    }
    add.push(...missing)
  }
  const days = cases.flatMap((c) => c.days)
  const ticked = tickedDays(days, ticks).length
  return { state: ticked === 0 ? false : ticked === days.length ? true : 'indeterminate', add, days, limited }
}
