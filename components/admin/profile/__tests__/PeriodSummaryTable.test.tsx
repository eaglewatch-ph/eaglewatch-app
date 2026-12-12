import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import PeriodSummaryTable from '@/components/admin/profile/PeriodSummaryTable'
import type { PeriodSummary } from '@/lib/duty-history/period-summary'

// The Absent column is the user-visible half of the three-bucket split: the
// table is where "Days of Duty" used to silently include a guard's absences.

afterEach(cleanup)

const period = (over: Partial<PeriodSummary> = {}): PeriodSummary => ({
  periodCode: 'PP05-2026',
  year: 2026,
  half: 1,
  monthIdx0: 2,
  startIso: '2026-03-01',
  endIso: '2026-03-15',
  daysInPeriod: 13,
  daysOfDuty: 9,
  daysOff: 3,
  daysAbsent: 1,
  tint: 'normal',
  detachmentName: 'Ayala East',
  detachmentId: 'd1',
  clientName: 'McDonalds',
  ...over,
})

const cells = () => within(screen.getByRole('row', { name: /PP05-2026/ })).getAllByRole('cell')

describe('PeriodSummaryTable', () => {
  it('renders an Absent column between Days of Duty and Days-Off', () => {
    render(<PeriodSummaryTable periods={[period()]} dmcHrefFor={() => null} />)
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['Period', 'Detachment', 'Days in Period', 'Days of Duty', 'Absent', 'Days-Off', 'Notes'])
  })

  it('shows the three buckets in the order the header promises', () => {
    render(<PeriodSummaryTable periods={[period()]} dmcHrefFor={() => null} />)
    // Days in Period, Days of Duty, Absent, Days-Off
    expect(cells().slice(2, 6).map((c) => c.textContent)).toEqual(['13', '9', '1', '3'])
  })

  it('highlights a period with absences and mutes one without', () => {
    render(<PeriodSummaryTable periods={[period()]} dmcHrefFor={() => null} />)
    expect(cells()[4]!.className).toContain('text-red-700')
    cleanup()
    render(<PeriodSummaryTable periods={[period({ daysAbsent: 0, daysOfDuty: 10 })]} dmcHrefFor={() => null} />)
    expect(cells()[4]!.className).toContain('text-gray-400')
  })

  it('links the period code to the DMC pivot when the parent resolves one', () => {
    render(<PeriodSummaryTable periods={[period()]} dmcHrefFor={() => '/dmc?x=1'} />)
    expect(screen.getByRole('link', { name: 'PP05-2026' })).toHaveAttribute('href', '/dmc?x=1')
  })

  it('renders the period code as plain text when there is no DMC link', () => {
    render(<PeriodSummaryTable periods={[period()]} dmcHrefFor={() => null} />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('PP05-2026')).toBeTruthy()
  })

  it('labels the tinted periods', () => {
    render(<PeriodSummaryTable periods={[period({ tint: 'excess' })]} dmcHrefFor={() => null} />)
    expect(screen.getByText('Excess Day-off')).toBeTruthy()
    cleanup()
    render(<PeriodSummaryTable periods={[period({ tint: 'lacking' })]} dmcHrefFor={() => null} />)
    expect(screen.getByText('Lacking Day-off')).toBeTruthy()
  })

  it('renders an em dash for a period with no resolvable detachment', () => {
    render(<PeriodSummaryTable periods={[period({ detachmentName: null })]} dmcHrefFor={() => null} />)
    expect(cells()[1]!.textContent).toBe('—')
  })
})
