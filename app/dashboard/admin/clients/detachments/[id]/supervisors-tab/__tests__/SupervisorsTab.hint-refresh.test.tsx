import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup, act, waitFor } from '@testing-library/react'

const loadSupervisorsTab = vi.fn()
// The promotion order strip loads by itself and has its own test.
vi.mock('@/components/promotion-order/OrderStatusStrip', () => ({ default: () => null }))
vi.mock('../load-actions', () => ({ loadSupervisorsTab: (...a: unknown[]) => loadSupervisorsTab(...a) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('../PeopleTable', () => ({ default: () => null }))
vi.mock('../ChangesList', () => ({ default: () => null }))
vi.mock('../DayOffCard', () => ({ default: () => null }))

import SupervisorsTab from '../SupervisorsTab'
import { announceDetachmentFormSaved } from '@/lib/detachments/form-dirty'

const tabData = (saGroupHint: unknown) => ({
  today: '2026-10-14', supervisors: [], assignedSupervisors: [], postedUnassigned: [], rows: [], headcount: null,
  headcountScope: null, tiers: [], headChips: [], audit: [], saGroupHint,
})

afterEach(() => { cleanup(); loadSupervisorsTab.mockReset() })

// Production failure: Save Detachment does not revalidate the page, so the tab kept the hint it loaded BEFORE the save
// (naming the previous SA, or none for an SA whose stores span two groups).
describe('SupervisorsTab — the SA group hint after a save', () => {
  it('reloads after a successful save and shows the new hint with the client\'s own button label', async () => {
    loadSupervisorsTab
      .mockResolvedValueOnce(tabData(null))
      .mockResolvedValueOnce(tabData({ saName: 'Ben Cruz', groups: [3], move: { kind: 'link', href: '/m', label: 'Move' } }))
    render(<SupervisorsTab detachmentId="det-1" renderKey="k" canEdit />)
    await waitFor(() => expect(loadSupervisorsTab).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/other stores are in/)).toBeNull()

    await act(async () => { announceDetachmentFormSaved() })

    await waitFor(() => expect(screen.getByText(/Ben Cruz's other stores are in group 3/)).toBeInTheDocument())
    expect(screen.getByText(/use Move on the/)).toBeInTheDocument()
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(2)
  })
})

// Production failure (#3473): the hint told every viewer to "use Move on the Manpower page", including one with no Manpower group right or a store
// the Manpower page does not list (no live staffing requirement): a link to a page with nothing to click.
describe('SupervisorsTab — the hint when the Manpower control is not available to the viewer', () => {
  it('keeps the group sentence and shows a plain alternative, no link, when the viewer cannot edit Manpower groups', async () => {
    loadSupervisorsTab.mockResolvedValueOnce(tabData({ saName: 'Ben Cruz', groups: [3], move: { kind: 'no_right' } }))
    render(<SupervisorsTab detachmentId="det-1" renderKey="k" canEdit />)
    await waitFor(() => expect(screen.getByText(/Ben Cruz's other stores are in group 3/)).toBeInTheDocument())
    expect(screen.getByText(/Ask an admin who can edit Manpower groups to move it/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Manpower page' })).toBeNull()
    expect(screen.queryByText(/use Move on the/)).toBeNull()
  })

  it('says the store is not on the Manpower page, no link, when it has no live staffing requirement', async () => {
    loadSupervisorsTab.mockResolvedValueOnce(tabData({ saName: 'Ben Cruz', groups: [3], move: { kind: 'no_requirement' } }))
    render(<SupervisorsTab detachmentId="det-1" renderKey="k" canEdit />)
    await waitFor(() => expect(screen.getByText(/no current staffing requirement, so it is not on the Manpower page/)).toBeInTheDocument())
    expect(screen.queryByRole('link', { name: 'Manpower page' })).toBeNull()
  })
})
