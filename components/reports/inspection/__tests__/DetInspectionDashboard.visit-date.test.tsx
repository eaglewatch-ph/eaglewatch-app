import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

// The Date / Time column, the date filter, the 30-day count and the CSV follow the VISIT (inspected_at), not the filing time.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))

import DetInspectionDashboard, { type DetRow } from '../DetInspectionDashboard'

const base = {
  submitted_by: 'u1', total_violations: 1, review_status: 'pending' as const, reviewer_notes: null, detachment_id: 'd1', sa_id: 'sa1',
  detachments: { name: 'Det 1' }, security_assistants: { full_name: 'SA One' },
}
// Visit 10-31 22:00-23:30 PHT, filed 11-02 10:00 PHT.
const dated: DetRow = { ...base, id: 'a', submitted_at: '2026-11-02T02:00:00Z', inspected_at: '2026-10-31T14:00:00Z', visit_date: '2026-10-31', end_date: '2026-10-31', time_in: '22:00:00', time_out: '23:30:00' }
const overnight: DetRow = { ...base, id: 'b', submitted_at: '2026-11-02T02:00:00Z', inspected_at: '2026-11-01T15:30:00Z', visit_date: '2026-11-01', end_date: '2026-11-02', time_in: '23:30:00', time_out: '00:30:00' }
const undated: DetRow = { ...base, id: 'c', submitted_at: '2026-11-02T02:00:00Z', inspected_at: '2026-11-02T02:00:00Z', visit_date: null, end_date: null, time_in: '09:00:00', time_out: '10:00:00' }

const NOW = Date.parse('2026-11-03T04:00:00Z')
const renderIt = (records: DetRow[]) => render(
  <DetInspectionDashboard
    records={records} isElevated detachmentOptions={[]} isAdmin currentUserId="u1" softDelete={vi.fn()}
    trashTab="inspection_det" auditResource="sa_inspection_det" viewHrefBase="/x" nowMs={NOW}
  />,
)
const dateInputs = () => Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]

afterEach(cleanup)

describe('DetInspectionDashboard visit date', () => {
  it('a dated row shows the visit date and the time in-out; an overnight one adds the end date', () => {
    renderIt([dated, overnight])
    const [a, b] = screen.getAllByTestId('visit-when').map((e) => e.textContent ?? '')
    expect(a).toContain('October 31, 2026')
    expect(a).toContain('10:00 PM - 11:30 PM')
    expect(b).toContain('11:30 PM - ')
    expect(b).toContain('November 2, 2026')
    expect(b).toContain('12:30 AM')
  })

  it('an undated row shows the filing time and a muted note', () => {
    renderIt([undated])
    const cell = screen.getByTestId('filed-when')
    expect(cell.textContent).toContain('Filed, no visit date')
    expect(cell.textContent).toContain('Nov 2, 2026')
    expect(screen.queryByTestId('visit-when')).toBeNull()
  })

  it('the date filter keeps a row by its VISIT day: filed 11-02 for a 10-31 visit is kept by to=10-31, dropped by from=11-01', () => {
    renderIt([dated])
    const [from, to] = dateInputs()
    fireEvent.change(to, { target: { value: '2026-10-31' } })
    expect(screen.getAllByTestId('visit-when')).toHaveLength(1)
    fireEvent.change(to, { target: { value: '' } })
    fireEvent.change(from, { target: { value: '2026-11-01' } })
    expect(screen.queryByTestId('visit-when')).toBeNull()
  })

  it('an undated row is filtered by its filing day', () => {
    renderIt([undated])
    const [from] = dateInputs()
    fireEvent.change(from, { target: { value: '2026-11-02' } })
    expect(screen.getAllByTestId('filed-when')).toHaveLength(1)
  })

  it('the 30-day KPI uses the visit instant (a visit 40 days ago filed yesterday is NOT in the last 30 days)', () => {
    const old: DetRow = { ...dated, id: 'o', inspected_at: '2026-09-24T02:00:00Z', visit_date: '2026-09-24', end_date: '2026-09-24', submitted_at: '2026-11-02T02:00:00Z' }
    renderIt([old, undated])
    const kpi = screen.getByText('Last 30 days').previousElementSibling as HTMLElement
    expect(kpi.textContent).toBe('1')
  })
})

describe('DetInspectionDashboard CSV', () => {
  let blobs: Blob[]
  beforeEach(() => {
    blobs = []
    vi.stubGlobal('URL', { createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:x' }, revokeObjectURL: vi.fn() })
    HTMLAnchorElement.prototype.click = vi.fn()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('exports Visit Date / Time In / Time Out / Filed, blank visit columns for an undated row', async () => {
    renderIt([dated, undated])
    fireEvent.click(screen.getByText('Export CSV'))
    const lines = (await blobs[0].text()).split('\n')
    expect(lines[0]).toBe('Visit Date,Time In,Time Out,Filed,SA,Detachment,Violations,Status,Reviewer Notes')
    expect(lines[1].startsWith('2026-10-31,22:00,23:30,')).toBe(true)
    expect(lines[2].startsWith(',,,')).toBe(true)
    expect(lines[2]).toContain('Nov 2, 2026')
  })
})
