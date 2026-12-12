import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import MissedDaysMonthGrid from '../MissedDaysMonthGrid'
import type { NoUirDayRow } from '@/lib/uir/queue-filters'

afterEach(cleanup)

const row = (report_date: string, duty_guards: number, zero_guards: number, one_guards: number): NoUirDayRow =>
  ({ report_date, duty_guards, zero_guards, one_guards })
const mapOf = (...rows: NoUirDayRow[]) => new Map(rows.map((r) => [r.report_date, r]))
const base = { from: '2026-11-01', to: '2026-11-30', lastCountable: '2026-11-20' }

describe('MissedDaysMonthGrid cell states', () => {
  it('guard mode: a day with no short guard is a check, one UIR is "1", none is "0", no duty is blank', () => {
    render(<MissedDaysMonthGrid {...base} mode="guard" days={mapOf(row('2026-11-02', 1, 0, 0), row('2026-11-03', 1, 0, 1), row('2026-11-04', 1, 1, 0))} />)
    expect(screen.getByLabelText('2 Nov: 2+ UIRs')).toHaveTextContent('✓')
    expect(screen.getByLabelText('3 Nov: 1 UIR')).toHaveTextContent('1')
    expect(screen.getByLabelText('4 Nov: no UIR')).toHaveTextContent('0')
    expect(screen.queryByLabelText(/^5 Nov/)).toBeNull() // no duty: an unlabelled blank
  })

  it('days after lastCountable are blank even when the data has a row for them (a day still open is not counted)', () => {
    render(<MissedDaysMonthGrid {...base} mode="guard" days={mapOf(row('2026-11-20', 1, 1, 0), row('2026-11-21', 1, 1, 0))} />)
    expect(screen.getByLabelText('20 Nov: no UIR')).toBeInTheDocument()
    expect(screen.queryByLabelText(/^21 Nov/)).toBeNull()
  })

  it('team mode shows the none and one counts visibly and the aria text spells them out', () => {
    render(<MissedDaysMonthGrid {...base} mode="team" days={mapOf(row('2026-11-13', 9, 3, 1), row('2026-11-14', 9, 0, 0), row('2026-11-15', 4, 1, 0))} />)
    const cell = screen.getByLabelText('13 Nov: 4 guards short (3 none, 1 one)')
    expect(cell).toHaveTextContent('3·1')
    expect(screen.getByLabelText('14 Nov: no guards short')).toHaveTextContent('✓')
    expect(screen.getByLabelText('15 Nov: 1 guard short (1 none, 0 one)')).toHaveTextContent('1·0')
  })
})

describe('MissedDaysMonthGrid interaction', () => {
  it('onPick fires with the day when a counted cell is clicked, and the selected cell is marked', () => {
    const onPick = vi.fn()
    render(<MissedDaysMonthGrid {...base} mode="team" days={mapOf(row('2026-11-13', 9, 3, 1))} onPick={onPick} selected="2026-11-13" />)
    const cell = screen.getByRole('button', { name: /^13 Nov/ })
    expect(cell).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(cell)
    expect(onPick).toHaveBeenCalledWith('2026-11-13')
  })

  it('blank and uncounted cells are not focusable controls', () => {
    const onPick = vi.fn()
    render(<MissedDaysMonthGrid {...base} mode="guard" days={mapOf(row('2026-11-25', 1, 1, 0), row('2026-11-03', 1, 1, 0))} onPick={onPick} />)
    // only 3 Nov is a control: 25 Nov is after lastCountable, every other day is blank
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })

  it('hrefFor makes counted cells links', () => {
    render(<MissedDaysMonthGrid {...base} mode="guard" days={mapOf(row('2026-11-04', 1, 1, 0))} hrefFor={(d) => `/x/day/${d}`} />)
    expect(screen.getByRole('link', { name: /^4 Nov/ })).toHaveAttribute('href', '/x/day/2026-11-04')
  })

  // MUTATION: drop the coveredOnly marker -> a covered day looks identical to an own day under a summary that counts only the own one.
  it('a coveredOnly cell is still a link but carries the view-only title and label', () => {
    render(<MissedDaysMonthGrid {...base} mode="guard" days={mapOf({ ...row('2026-11-04', 1, 1, 0), coveredOnly: true } as NoUirDayRow, row('2026-11-05', 1, 1, 0))} hrefFor={(d) => `/x/day/${d}`} />)
    const cov = screen.getByRole('link', { name: /^4 Nov.*Covered site: view only/ })
    expect(cov).toHaveAttribute('href', '/x/day/2026-11-04')
    expect(cov).toHaveAttribute('title', 'Covered site: view only')
    expect(screen.getByRole('link', { name: /^5 Nov/ })).not.toHaveAttribute('title')
  })

  it('a month label heads each month in the range', () => {
    render(<MissedDaysMonthGrid from="2026-10-26" to="2026-11-08" lastCountable="2026-11-08" mode="team" days={new Map()} />)
    expect(screen.getByText('Oct 2026')).toBeInTheDocument()
    expect(screen.getByText('Nov 2026')).toBeInTheDocument()
  })
})
