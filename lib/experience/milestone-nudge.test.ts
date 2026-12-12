import { describe, it, expect } from 'vitest'
import { planMilestoneNudge } from './milestone-nudge'
import type { MilestoneAwardRow, MilestoneAwardStatus } from './types'

const row = (
  monthKey: string,
  milestoneYears: number,
  status: MilestoneAwardStatus,
  overrides: Partial<MilestoneAwardRow> = {},
): MilestoneAwardRow => ({
  id: `${monthKey}-${milestoneYears}-${status}-${Math.random()}`,
  name: 'Guard',
  code: null,
  detachment: 'Site A',
  milestoneYears,
  anniversaryDate: `${monthKey}-15`,
  monthKey,
  status,
  awardId: status === 'pending' ? null : 'award-1',
  prepared: null,
  awarded: null,
  skipped: null,
  ...overrides,
})

describe('planMilestoneNudge', () => {
  it('stays silent when last month has zero milestones', () => {
    const plan = planMilestoneNudge([], '2026-06', '2026-07')
    expect(plan).toEqual({ notify: false, lastMonthKey: '2026-06', totalLastMonth: 0 })
  })

  it('stays silent when every last-month milestone is already actioned', () => {
    const rows = [
      row('2026-06', 1, 'prepared'),
      row('2026-06', 5, 'awarded'),
      row('2026-06', 10, 'skipped'),
    ]
    const plan = planMilestoneNudge(rows, '2026-06', '2026-07')
    expect(plan).toEqual({ notify: false, lastMonthKey: '2026-06', totalLastMonth: 3 })
  })

  it('ignores other months entirely when deciding last month', () => {
    const rows = [
      row('2026-05', 1, 'pending'), // 2 months ago — irrelevant
      row('2026-07', 1, 'pending'), // this month — irrelevant to the silent check
    ]
    const plan = planMilestoneNudge(rows, '2026-06', '2026-07')
    expect(plan.notify).toBe(false)
    expect(plan.totalLastMonth).toBe(0)
  })

  it('notifies with correct un-actioned / total counts when some are un-actioned', () => {
    const rows = [
      row('2026-06', 1, 'pending'),
      row('2026-06', 1, 'prepared'),
      row('2026-06', 5, 'pending'),
    ]
    const plan = planMilestoneNudge(rows, '2026-06', '2026-07')
    expect(plan.notify).toBe(true)
    if (!plan.notify) throw new Error('expected notify')
    expect(plan.totalLastMonth).toBe(3)
    expect(plan.unactionedLastMonth).toBe(2)
    expect(plan.lastMonthKey).toBe('2026-06')
  })

  it('breaks down un-actioned counts by tier, in ladder order, omitting empty tiers', () => {
    const rows = [
      row('2026-06', 1, 'pending'),
      row('2026-06', 1, 'pending'),
      row('2026-06', 25, 'pending'),
      row('2026-06', 10, 'pending'),
      row('2026-06', 5, 'awarded'), // actioned — must not count toward the 5yr tier
    ]
    const plan = planMilestoneNudge(rows, '2026-06', '2026-07')
    expect(plan.notify).toBe(true)
    if (!plan.notify) throw new Error('expected notify')
    // 5 is dropped (its only row is actioned), as are the untouched 15/20/30
    // rungs — otherwise the nudge text is mostly zeroes.
    expect(plan.tierBreakdown).toEqual([
      { years: 1, count: 2 },
      { years: 10, count: 1 },
      { years: 25, count: 1 },
    ])
  })

  it('includes this month\'s upcoming-anniversary heads-up count in the same plan', () => {
    const rows = [
      row('2026-06', 1, 'pending'),
      row('2026-07', 1, 'pending'),
      row('2026-07', 5, 'prepared'),
      row('2026-08', 1, 'pending'), // future month — not "this month"
    ]
    const plan = planMilestoneNudge(rows, '2026-06', '2026-07')
    expect(plan.notify).toBe(true)
    if (!plan.notify) throw new Error('expected notify')
    expect(plan.thisMonthKey).toBe('2026-07')
    expect(plan.upcomingThisMonth).toBe(2) // both 2026-07 rows, regardless of status
  })
})
