// The SP inspection card states WHICH time frame it shows: the typed visit span (dated rows) or "Logged by submit time" (legacy rows).
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import DaySections from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/DaySections'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'

const base: DayVisit = {
  source: 'sp_mcdo', id: 'sp-1', workDate: '2026-11-04', storeId: 'd1', storeName: 'McDo X', guardName: 'Juan',
  arrivedAt: null, departedAt: null, travelMins: 10, spentMins: 60, checks: {}, ratings: {}, findings: null, label: null,
}
// 11:30 PM Nov 4 PHT = 15:30Z; 12:30 AM Nov 5 PHT = 16:30Z
const dated: DayVisit = { ...base, typedSpan: true, arrivedAt: '2026-11-04T15:30:00.000Z', departedAt: '2026-11-04T16:30:00.000Z' }

const text = (el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ').replace(/ | /g, ' ')
function visitLine() { return screen.getByTestId('inspection-span') }

describe('InspectionCard visit span', () => {
  it('overnight dated visit: start time + date, arrow, end time + end date', () => {
    render(<DaySections slice={null} pay={null} visits={[dated]} />)
    expect(text(visitLine())).toBe('Visit 11:30 PM Nov 4 → 12:30 AM Nov 5')
  })
  it('same-day dated visit: the end date is omitted', () => {
    render(<DaySections slice={null} pay={null} visits={[{ ...dated, arrivedAt: '2026-11-04T02:00:00.000Z', departedAt: '2026-11-04T03:30:00.000Z' }]} />)
    expect(text(visitLine())).toBe('Visit 10:00 AM Nov 4 → 11:30 AM')
  })
  it('legacy SP row: "Logged by submit time" and no visit span', () => {
    render(<DaySections slice={null} pay={null} visits={[{ ...base, arrivedAt: '2026-11-04T01:00:00.000Z', departedAt: '2026-11-04T02:00:00.000Z' }]} />)
    expect(text(visitLine())).toBe('Logged by submit time')
    expect(screen.queryByText(/Visit /)).toBeNull()
  })
  it('detachment inspection rows are unchanged (no span line)', () => {
    render(<DaySections slice={null} pay={null} visits={[{ ...base, source: 'det_mcdo', arrivedAt: '2026-11-04T01:00:00.000Z' }]} />)
    expect(screen.queryByTestId('inspection-span')).toBeNull()
  })
})

describe('DaySections heading level', () => {
  const names = ['Pay that day', 'Visits', 'Other activities and critical incidents', 'Sound-offs']
  it('defaults to h2 (the day page is unchanged)', () => {
    render(<DaySections slice={null} pay={null} visits={[]} />)
    for (const n of names) expect(screen.getByRole('heading', { level: 2, name: n })).toBeInTheDocument()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })
  it('headingLevel=3 renders every section heading as h3 and keeps the region labelled by it', () => {
    render(<DaySections slice={null} pay={null} visits={[]} headingLevel={3} />)
    for (const n of names) {
      expect(screen.getByRole('heading', { level: 3, name: n })).toBeInTheDocument()
      expect(screen.getByRole('region', { name: n })).toBeInTheDocument()
    }
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0)
  })
})
