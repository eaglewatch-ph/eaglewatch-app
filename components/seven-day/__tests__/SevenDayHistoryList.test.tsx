// The guard's 7th-day duty history. Failures caught: one client's days dropped from a mixed history, a load failure that reads as "no days on record"
// (hiding a guard's real history), and a third streak in a month that carries no flag.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { SevenDayHistoryList } from '../SevenDayHistoryList'
import type { SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'

afterEach(cleanup)

const day = (id: string, status: SevenDayStatus, over: Partial<SevenDayDay> = {}): SevenDayDay => ({
  id, work_date: '2027-01-10', detachment_id: 'det1', detachment_name: 'Store One', client_kind: 'mcdonalds', shift: 'DS', day_number: 7, status, version: 1,
  pending_since: null, overdue: false, rejected: false, missing_since: null, current_submission: null, current_decision: null, links: [], ...over,
})
const group = (days: SevenDayDay[], over: Partial<SevenDayGroup> = {}): SevenDayGroup => ({
  guard_id: 'g1', guard_full_name: 'Sample, Guard', guard_last_name: 'Sample', guard_first_name: 'Guard', guard_code: 'G-0001', streak_start: '2027-01-04',
  streak_bounded: true, client_kind: 'mcdonalds', first_work_date: '2027-01-10', last_work_date: '2027-01-10', day_count: days.length, repeat_this_month: 1, days, ...over,
})

describe('SevenDayHistoryList', () => {
  it('lists the days of both clients with their status, and flags the third streak of the month', () => {
    const mixed = [
      group([day('a', 'approved'), day('b', 'rejected', { work_date: '2027-01-11', rejected: true, day_number: 8 })], { repeat_this_month: 3 }),
      group([day('c', 'pending_sa', { client_kind: 'planet-sports', detachment_name: 'Shop Two' })], { streak_start: '2027-01-20', client_kind: 'planet-sports' }),
    ]
    render(<SevenDayHistoryList groups={mixed} totalGroups={2} loadFailed={false} />)
    expect(screen.getAllByText(/McDonalds · Store One/)).toHaveLength(2)
    expect(screen.getByText(/Planet Sports · Shop Two/)).toBeTruthy()
    expect(screen.getByText('Approved')).toBeTruthy()
    expect(screen.getByText('Pending SA')).toBeTruthy()
    expect(screen.getByText('For discipline')).toBeTruthy()
    expect(screen.getAllByText('3+ streaks this month')).toHaveLength(1)
  })

  it('a load failure is an error line, not the empty text', () => {
    render(<SevenDayHistoryList groups={[]} totalGroups={0} loadFailed />)
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't load/)
    expect(screen.queryByText('No 7th-day duty days on record.')).toBeNull()
  })

  it('an empty history says so, and a cut list says how many streaks are shown', () => {
    const { rerender } = render(<SevenDayHistoryList groups={[]} totalGroups={0} loadFailed={false} />)
    expect(screen.getByText('No 7th-day duty days on record.')).toBeTruthy()
    rerender(<SevenDayHistoryList groups={[group([day('a', 'approved')])]} totalGroups={130} loadFailed={false} />)
    expect(screen.getByText(/Showing the latest 1 of 130 streaks/)).toBeTruthy()
  })
})
