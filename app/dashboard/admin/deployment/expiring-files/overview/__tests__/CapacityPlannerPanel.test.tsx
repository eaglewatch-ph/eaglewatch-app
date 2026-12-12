import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import CapacityPlannerPanel from '../CapacityPlannerPanel'
import { measureClinicFlow } from '@/lib/doc201/clinic-planner'

// One 7-day bucket per entry, today = 2026-11-09 (84 days = 12 full weeks).
function flowWith(weeklyCounts: number[]) {
  const days = weeklyCounts.map((c, i) => {
    const k = weeklyCounts.length - 1 - i // weeks back from today
    const d = new Date(Date.parse('2026-11-09T12:00:00Z') - k * 7 * 86_400_000)
    return { day: d.toISOString().slice(0, 10), clearances: c, inflow: 1 }
  })
  return measureClinicFlow(days, '2026-08-18', '2026-11-09')
}

const cohorts = [{ month: '2026-11', count: 30 }, { month: '2026-12', count: 20 }]

function open() {
  fireEvent.click(screen.getByRole('button', { name: /clinic capacity planner/i }))
}

describe('CapacityPlannerPanel (one unit: a guard clinic episode over APE + Chest PA)', () => {
  it('states its scope and counts the backlog in guards', () => {
    render(<CapacityPlannerPanel backlog={42} monthlyCohorts={cohorts} startDate="2026-11-09" flow={null} />)
    open()
    expect(screen.getByText(/Scope: APE \+ Chest PA, one visit per guard\./)).toBeTruthy()
    expect(screen.getByText(/42 guards overdue now/)).toBeTruthy()
    expect(screen.getByText(/guards$/)).toBeTruthy() // the capacity input's unit
  })

  it('the measured line says guards a week and "observed clearances, as recorded"; the help explains administrative dates', () => {
    render(<CapacityPlannerPanel backlog={42} monthlyCohorts={cohorts} startDate="2026-11-09" flow={flowWith([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])} />)
    open()
    expect(screen.getByText(/guards a week \(observed clearances, as recorded\)/)).toBeTruthy()
    expect(screen.getByText(/Event dates are administrative: a\s+batch import lands on its import day/)).toBeTruthy()
  })

  it('draws a labelled weekly-clearance sparkline when there are at least three weeks of data', () => {
    render(<CapacityPlannerPanel backlog={42} monthlyCohorts={cohorts} startDate="2026-11-09" flow={flowWith([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])} />)
    open()
    const trend = screen.getByTestId('clearance-trend')
    expect(trend.getAttribute('role')).toBe('img')
    expect(trend.getAttribute('aria-label')).toMatch(/Observed clearances per week over the last 12 weeks.*low 8, high 19, latest 19 guards/)
    expect(trend.querySelector('svg polyline')).not.toBeNull()
  })

  it('shows no trend (and no measured toggle) without a measured rate', () => {
    render(<CapacityPlannerPanel backlog={42} monthlyCohorts={cohorts} startDate="2026-11-09" flow={null} />)
    open()
    expect(screen.queryByTestId('clearance-trend')).toBeNull()
    expect(screen.queryByText(/Measured rate/)).toBeNull()
  })
})
