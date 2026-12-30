// The counting behind 7th-Day Approvals. Pure and client-safe: the screen builds its cases from the same days its lists show, so a total and the
// list it opens cannot disagree.
//
// A CASE here is one guard's streak at one client, in one status. (The monthly summary counts per submission, so its numbers can differ.)
// The SAs of a case are those of the sites of its days IN THAT STATUS; two SAs each count it, a page total counts it once.
// Waiting cases come from the approval list (waitingCases), every other status from the overview read (buildOverview): no number mixes the two.
import { guardLabel } from '@/components/seven-day/helpers'
import { dayFiledAt, type ApprovalRow } from './approvals'
import { reasonLabel, type ReasonPreset } from './presets'
import { NO_SA, type SummaryDuty, type SummaryRef } from './summary'
import type { SevenDayAdvance, SevenDayClientKind, SevenDayStatus } from './types'

/** One duty day as the overview read gives it. */
export type OverviewDuty = SummaryDuty & { client: SevenDayClientKind; guardFullName: string | null }

export type OverviewStatus = Extract<SevenDayStatus, 'pending_sa' | 'returned' | 'approved' | 'rejected'>
export type CaseStatus = OverviewStatus | 'for_approval'

export type CaseDay = {
  id: string
  workDate: string
  siteId: string
  /** The current SAs of this day's site; NO_SA alone when it has none. */
  sas: SummaryRef[]
  reason: ReasonPreset | null
  relieverAsked: boolean | null
  /** When the day's waiting reason was FIRST filed. Waiting cases only; null otherwise, or when it is not readable. */
  waitingSince: string | null
}

export type OverviewCase = {
  /** `client:guard:streakStart:status` */
  key: string
  client: SevenDayClientKind
  status: CaseStatus
  guardId: string
  guardName: string
  /** The stored full name, for the guard search only: `guardName` is "Last, First". */
  guardFullName: string | null
  guardCode: string | null
  streakStart: string
  /** In date order. */
  days: CaseDay[]
  sites: SummaryRef[]
  sas: SummaryRef[]
  /** The reasons' names (with the reliever answer), distinct, in day order. */
  reasons: string[]
  /** The first day of this case: what "Open case" points at. */
  dutyId: string
}

export type SaCounts = {
  sa: SummaryRef
  waiting: number
  /** The oldest waiting day at this SA's sites. */
  oldestWaitingSince: string | null
  noReason: number
  returned: number
  approved: number
  rejected: number
}

const COUNT_COLUMN = { for_approval: 'waiting', pending_sa: 'noReason', returned: 'returned', approved: 'approved', rejected: 'rejected' } as const

type CaseInput = Omit<OverviewCase, 'key' | 'days' | 'sites' | 'sas' | 'reasons' | 'dutyId'> & {
  id: string
  workDate: string
  siteId: string
  siteName: string
  reason: ReasonPreset | null
  relieverAsked: boolean | null
  waitingSince: string | null
}

const uniqueRefs = (refs: readonly SummaryRef[]) => [...new Map(refs.map((r) => [r.id, r])).values()]

export function sasOfSite(sasBySite: ReadonlyMap<string, readonly SummaryRef[]>, siteId: string): SummaryRef[] {
  const assigned = sasBySite.get(siteId)
  return assigned?.length ? uniqueRefs(assigned) : [NO_SA]
}

/** Every site an SA name is needed for. An advance request can be at a site no case has. */
export function siteIdsForSas(duties: readonly OverviewDuty[], rows: readonly ApprovalRow[], advance: readonly SevenDayAdvance[]): string[] {
  return [...new Set([
    ...duties.map((d) => d.siteId),
    ...rows.flatMap((r) => r.group.days.map((d) => d.detachment_id)),
    ...advance.map((a) => a.detachment_id),
  ])]
}

/** The earliest filing among the days; null when none is readable. */
export function waitingSinceOf(days: readonly CaseDay[]): string | null {
  return days.reduce<string | null>((best, d) => (d.waitingSince && (best === null || Date.parse(d.waitingSince) < Date.parse(best)) ? d.waitingSince : best), null)
}

/** Distinct, in the days' order. */
export const reasonsOf = (days: readonly CaseDay[]): string[] => [...new Set(days.flatMap((d) => (d.reason ? [reasonLabel(d.reason, d.relieverAsked)] : [])))]

/** Cases in the order their first day was given. */
function toCases(inputs: readonly CaseInput[], sasBySite: ReadonlyMap<string, readonly SummaryRef[]>): OverviewCase[] {
  const groups = new Map<string, CaseInput[]>()
  for (const d of inputs) {
    const key = `${d.client}:${d.guardId}:${d.streakStart}:${d.status}`
    const list = groups.get(key)
    if (list) list.push(d)
    else groups.set(key, [d])
  }
  return [...groups].map(([key, list]): OverviewCase => {
    const sorted = [...list].sort((a, b) => a.workDate.localeCompare(b.workDate))
    const first = sorted[0]
    const days = sorted.map((d) => ({ id: d.id, workDate: d.workDate, siteId: d.siteId, sas: sasOfSite(sasBySite, d.siteId), reason: d.reason, relieverAsked: d.relieverAsked, waitingSince: d.waitingSince }))
    return {
      key,
      client: first.client,
      status: first.status,
      guardId: first.guardId,
      guardName: first.guardName,
      guardFullName: first.guardFullName,
      guardCode: first.guardCode,
      streakStart: first.streakStart,
      days,
      sites: uniqueRefs(sorted.map((d) => ({ id: d.siteId, name: d.siteName }))),
      sas: uniqueRefs(days.flatMap((d) => d.sas)),
      reasons: reasonsOf(days),
      dutyId: first.id,
    }
  })
}

const isOverviewStatus = (s: SevenDayStatus): s is OverviewStatus => s === 'pending_sa' || s === 'returned' || s === 'approved' || s === 'rejected'

/** The cases with no reason yet, returned, approved and rejected. The reader has already limited the decided ones to the month. */
export function buildOverview(duties: readonly OverviewDuty[], sasBySite: ReadonlyMap<string, readonly SummaryRef[]>): OverviewCase[] {
  const inputs = duties.flatMap((d): CaseInput[] => (isOverviewStatus(d.status) ? [{ ...d, status: d.status, waitingSince: null }] : []))
  return toCases(inputs, sasBySite).sort(
    (a, b) => a.days[0].workDate.localeCompare(b.days[0].workDate) || a.guardName.localeCompare(b.guardName) || a.key.localeCompare(b.key),
  )
}

/** The waiting cases of the approval list, in its order, from the days that are still for approval. */
export function waitingCases(rows: readonly ApprovalRow[], sasBySite: ReadonlyMap<string, readonly SummaryRef[]>): OverviewCase[] {
  const inputs = rows.flatMap(({ group }) =>
    group.days
      .filter((d) => d.status === 'for_approval')
      .map((d): CaseInput => ({
        id: d.id,
        client: group.client_kind,
        status: 'for_approval',
        guardId: group.guard_id,
        guardName: guardLabel(group),
        guardFullName: group.guard_full_name,
        guardCode: group.guard_code,
        streakStart: group.streak_start,
        workDate: d.work_date,
        siteId: d.detachment_id,
        // The list reader's names are best effort.
        siteName: d.detachment_name ?? '—',
        reason: d.current_submission?.reason_preset ?? null,
        relieverAsked: d.current_submission?.reliever_asked ?? null,
        waitingSince: dayFiledAt(d),
      })),
  )
  return toCases(inputs, sasBySite)
}

/** One row per SA that has any case: most waiting first, then most with no reason. */
export function countBySa(waiting: readonly OverviewCase[], overview: readonly OverviewCase[]): SaCounts[] {
  const rows = new Map<string, SaCounts>()
  for (const c of [...waiting, ...overview]) {
    for (const sa of c.sas) {
      let row = rows.get(sa.id)
      if (!row) {
        row = { sa, waiting: 0, oldestWaitingSince: null, noReason: 0, returned: 0, approved: 0, rejected: 0 }
        rows.set(sa.id, row)
      }
      row[COUNT_COLUMN[c.status]]++
      if (c.status !== 'for_approval') continue
      const since = waitingSinceOf(c.days.filter((d) => d.sas.some((s) => s.id === sa.id)))
      if (since && (!row.oldestWaitingSince || Date.parse(since) < Date.parse(row.oldestWaitingSince))) row.oldestWaitingSince = since
    }
  }
  return [...rows.values()].sort((a, b) => b.waiting - a.waiting || b.noReason - a.noReason || a.sa.name.localeCompare(b.sa.name) || a.sa.id.localeCompare(b.sa.id))
}
