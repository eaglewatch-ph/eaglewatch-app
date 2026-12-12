import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('@/app/dashboard/reports/securityassistant/uir/actions', () => ({ updateUir: vi.fn() }))
vi.mock('@/components/reports/RiskCategorySelect', () => ({ default: () => null }))

import StackedUirEditor from '../StackedUirEditor'

afterEach(cleanup)
const base = {
  id: 'u1', uir_ref: 'UIR-1', incident_date: '2026-11-10T10:00:00Z', created_at: '2026-11-10T10:30:00Z', filed_at: '2026-11-10T10:30:00Z',
  review_status: 'pending', risk_category: null,
  who_text: 'A who', what_text: 'A what', when_text: null, where_text: null, why_text: null,
  actions_taken: null, agency_notified: false, guard_controllable: null, reviewer_notes: null, narrative_rev: 1,
}

describe('StackedUirEditor — duty day', () => {
  it('labels a UIR written after midnight (its Manila date is after the duty day) and says why', () => {
    // 2026-11-10T10:00Z = 18:00 on the 10th in Manila; 2026-11-10T20:00Z = 04:00 on the 11th
    render(<StackedUirEditor uirs={[base, { ...base, id: 'u2', uir_ref: 'UIR-2', incident_date: '2026-11-10T20:00:00Z' }]} dutyDate="2026-11-10" />)
    expect(screen.getAllByText('after midnight')).toHaveLength(1)
    expect(screen.getByText(/for this duty day\. Night shift: UIRs up to 8 AM count for the night before\./)).toBeTruthy()
  })
  it('no label without a dutyDate', () => {
    render(<StackedUirEditor uirs={[{ ...base, incident_date: '2026-11-10T20:00:00Z' }]} />)
    expect(screen.queryByText('after midnight')).toBeNull()
  })
  it('shows the Filed late chip from filed_at (not created_at)', () => {
    render(<StackedUirEditor uirs={[
      { ...base, filed_at: '2026-11-13T02:00:00Z' },
      { ...base, id: 'u3', uir_ref: 'UIR-3', filed_at: '2026-11-10T11:00:00Z', created_at: '2026-11-14T11:00:00Z' }, // offline replay: on time
    ]} />)
    expect(screen.getAllByText('Filed late')).toHaveLength(1)
  })
})
