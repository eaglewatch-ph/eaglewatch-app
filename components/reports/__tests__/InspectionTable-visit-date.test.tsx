// The table's date column is the VISIT date (inspectionInstant); the filing date appears only when it falls on another PHT day.
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))

import InspectionTable, { type InspectionRow } from '../InspectionTable'

function row(id: string, submitted_at: string, inspected_at?: string | null): InspectionRow {
  return {
    id, sa_id: 'sa1', store_id: 's1', inspection_ref: `REF-${id}`, submitted_at, inspected_at, overall_score: 8, guard_name: null,
    travel_time_mins: null, time_spent_mins: null, submitted_by: 'u1', stores: { name: 'Store 1' }, security_assistants: { full_name: 'SA' },
  }
}

const late = row('late', '2026-09-02T02:00:00Z', '2026-08-31T02:00:00Z')      // visited Aug 31 (PHT), filed Sep 2
const sameDay = row('same', '2026-09-02T08:00:00Z', '2026-09-02T02:00:00Z')    // visited and filed Sep 2 (PHT)
const legacy = row('legacy', '2026-09-02T02:00:00Z', null)                      // no visit date: the filing date is the date

describe.each(['table', 'cards'] as const)('InspectionTable (%s) — visit date', (view) => {
  const renderRows = (rows: InspectionRow[]) => render(<InspectionTable rows={rows} isElevated={false} view={view} />)

  it('a late-filed row shows the visit date and a "Filed" line', () => {
    renderRows([late])
    expect(screen.getByText(/Aug 31, 2026/)).toBeTruthy()
    expect(screen.getByText(/Sep 2, 2026/)).toBeTruthy()
    expect(screen.getByText(/Filed/)).toBeTruthy()
  })

  it('a row visited and filed on the same PHT day has no Filed line', () => {
    renderRows([sameDay])
    expect(screen.getByText(/Sep 2, 2026/)).toBeTruthy()
    expect(screen.queryByText(/Filed/)).toBeNull()
  })

  it('a legacy row shows its filing date as the date and no Filed line', () => {
    renderRows([legacy])
    expect(screen.getByText(/Sep 2, 2026/)).toBeTruthy()
    expect(screen.queryByText(/Filed/)).toBeNull()
  })
})

describe('InspectionTable — headers', () => {
  it('the table header reads "Visit date"', () => {
    render(<InspectionTable rows={[late]} isElevated={false} view="table" />)
    expect(screen.getByText('Visit date')).toBeTruthy()
  })
  it('the card labels read "Visit date" and "Filed"', () => {
    render(<InspectionTable rows={[late]} isElevated={false} view="cards" />)
    expect(screen.getByText('Visit date')).toBeTruthy()
    expect(screen.getByText('Filed')).toBeTruthy()
  })
})
