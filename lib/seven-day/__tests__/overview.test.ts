// The counting behind 7th-Day Approvals. Failures caught: a total that differs from the list it opens; a case with two SAs counted twice in the
// page total; an SA still charged with a case, or an old wait, after their day was decided; one guard's streak at two clients merged into one.
import { describe, expect, it } from 'vitest'
import { casesAtSa } from '@/components/seven-day/approvals/model'
import type { ApprovalRow } from '../approvals'
import { buildOverview, countBySa, waitingCases, waitingSinceOf, type OverviewDuty } from '../overview'
import { NO_SA } from '../summary'
import type { SevenDayClientKind, SevenDayDay, SevenDayStatus } from '../types'

const SA_ONE = { id: 'sa-1', name: 'Sample SA One' }
const SA_TWO = { id: 'sa-2', name: 'Sample SA Two' }
const SAS = new Map([['site-a', [SA_ONE]], ['site-b', [SA_TWO]], ['site-both', [SA_ONE, SA_TWO]]])

const duty = (id: string, status: SevenDayStatus, over: Partial<OverviewDuty> = {}): OverviewDuty => ({
  id, client: 'mcdonalds', guardId: 'g1', guardName: 'Sample, Guard', guardFullName: 'Guard Sample', guardCode: 'G-0001', workDate: '2027-01-10', streakStart: '2027-01-04',
  status, submissionId: null, reason: null, relieverAsked: null, siteId: 'site-a', siteName: 'Site', siteOpen: true, ...over,
})

const day = (id: string, work_date: string, detachment_id: string, filed: string, status: SevenDayStatus = 'for_approval') =>
  ({ id, work_date, detachment_id, detachment_name: 'Site', status, current_submission: { reason_preset: 'emergency', created_at: filed }, links: [] }) as unknown as SevenDayDay

const row = (days: SevenDayDay[], client: SevenDayClientKind = 'mcdonalds'): ApprovalRow => ({
  key: `${client}:g1:2027-01-04`,
  waitingSince: null,
  group: {
    guard_id: 'g1', guard_full_name: 'Guard Sample', guard_last_name: 'Sample', guard_first_name: 'Guard', guard_code: 'G-0001', streak_start: '2027-01-04',
    streak_bounded: true, client_kind: client, first_work_date: days[0].work_date, last_work_date: days[days.length - 1].work_date,
    day_count: days.length, repeat_this_month: 1, days,
  },
})

describe('buildOverview', () => {
  it('makes one case per status of a streak, so each count is the number of rows its list shows', () => {
    const cases = buildOverview([
      duty('d2', 'returned', { workDate: '2027-01-11' }),
      duty('d3', 'returned', { workDate: '2027-01-12', siteId: 'site-none' }),
      duty('d1', 'pending_sa', { workDate: '2027-01-10' }),
      duty('d4', 'void', { workDate: '2027-01-13' }),
      duty('d5', 'for_approval', { workDate: '2027-01-14' }),
    ], SAS)
    expect(cases.map((c) => [c.status, c.dutyId, c.days.map((d) => d.id)])).toEqual([['pending_sa', 'd1', ['d1']], ['returned', 'd2', ['d2', 'd3']]])
    const bySa = countBySa([], cases)
    expect(bySa.map((r) => [r.sa.id, r.noReason, r.returned])).toEqual([['sa-1', 1, 1], [NO_SA.id, 0, 1]])
    for (const r of bySa) {
      const listed = cases.filter((c) => c.sas.some((s) => s.id === r.sa.id))
      expect(listed.filter((c) => c.status === 'returned')).toHaveLength(r.returned)
      expect(listed.filter((c) => c.status === 'pending_sa')).toHaveLength(r.noReason)
    }
  })
})

describe('casesAtSa', () => {
  // Another SA's reason shown beside this SA's dates reads as this SA's reason, and "Open case" lands on the other SA's day.
  it("keeps only the reasons and first day of the SA's own days", () => {
    const cases = buildOverview([
      duty('d1', 'returned', { workDate: '2027-01-10', reason: 'emergency' }),
      duty('d2', 'returned', { workDate: '2027-01-11', reason: 'no_reliever', siteId: 'site-b' }),
    ], SAS)
    expect(casesAtSa(cases, 'sa-2').map((c) => [c.reasons, c.dutyId])).toEqual([[['No reliever available'], 'd2']])
  })
})

describe('waitingCases', () => {
  it('counts a case of two SAs once in the list and once under each SA', () => {
    const waiting = waitingCases([row([day('d1', '2027-01-10', 'site-both', '2027-01-11T00:00:00Z')])], SAS)
    expect(waiting).toHaveLength(1)
    expect(countBySa(waiting, []).map((r) => [r.sa.id, r.waiting])).toEqual([['sa-1', 1], ['sa-2', 1]])
  })

  it('drops an SA and their older wait once their day is decided', () => {
    const waiting = waitingCases([row([
      day('d1', '2027-01-10', 'site-a', '2027-01-11T00:00:00Z', 'approved'),
      day('d2', '2027-01-11', 'site-b', '2027-01-12T00:00:00Z'),
    ])], SAS)
    expect(waiting[0].days.map((d) => d.id)).toEqual(['d2'])
    expect(waitingSinceOf(waiting[0].days)).toBe('2027-01-12T00:00:00Z')
    expect(countBySa(waiting, []).map((r) => [r.sa.id, r.waiting, r.oldestWaitingSince])).toEqual([['sa-2', 1, '2027-01-12T00:00:00Z']])
  })

  it('dates each SA’s oldest wait from the days at their own sites', () => {
    const waiting = waitingCases([row([
      day('d1', '2027-01-10', 'site-a', '2027-01-11T00:00:00Z'),
      day('d2', '2027-01-11', 'site-b', '2027-01-13T00:00:00Z'),
    ])], SAS)
    expect(countBySa(waiting, []).map((r) => r.oldestWaitingSince)).toEqual(['2027-01-11T00:00:00Z', '2027-01-13T00:00:00Z'])
  })

  // The walk back must stop at a decision: a returned or reopened day's earlier filings are not this wait, a change after them still is.
  it('dates a resent day from the resend, and a day changed after a reopen from before the change', () => {
    const link = (id: number, filed: string, supersededAs: string | null, decision: string | null = null) =>
      ({ id: String(id), superseded_at: supersededAs && '2027-01-20T00:00:00Z', superseded_reason: supersededAs, decision_id: decision, submission: { created_at: filed } })
    const withLinks = (d: SevenDayDay, links: ReturnType<typeof link>[]) => ({ ...d, links }) as unknown as SevenDayDay
    const waiting = waitingCases([row([
      withLinks(day('d1', '2027-01-10', 'site-a', '2027-01-13T00:00:00Z'), [link(1, '2027-01-11T00:00:00Z', 'resubmitted', 'returned-1'), link(2, '2027-01-13T00:00:00Z', null)]),
      withLinks(day('d2', '2027-01-11', 'site-a', '2027-01-18T00:00:00Z'), [
        link(3, '2027-01-12T00:00:00Z', 'reopened', 'approved-1'), link(4, '2027-01-12T00:00:00Z', 'resubmitted'), link(5, '2027-01-18T00:00:00Z', null),
      ]),
    ])], SAS)
    expect(waiting[0].days.map((d) => d.waitingSince)).toEqual(['2027-01-13T00:00:00Z', '2027-01-12T00:00:00Z'])
  })

  it('keeps one guard’s same streak at two clients apart', () => {
    const at = (id: string, client: SevenDayClientKind) => row([day(id, '2027-01-10', 'site-a', '2027-01-11T00:00:00Z')], client)
    const waiting = waitingCases([at('d1', 'mcdonalds'), at('d2', 'planet-sports')], SAS)
    expect(waiting.map((c) => c.key)).toEqual(['mcdonalds:g1:2027-01-04:for_approval', 'planet-sports:g1:2027-01-04:for_approval'])
    expect(countBySa(waiting, [])[0].waiting).toBe(2)
  })
})
