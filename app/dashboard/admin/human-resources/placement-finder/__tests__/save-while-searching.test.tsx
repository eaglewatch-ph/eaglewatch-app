// Issue 834: a map click moves the pin at once while the new search is still running. A save made in that gap stored the
// new place with a site picked for the old one, so the applicant form must not save until the search answers.
import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PlacementFinderClient } from '../PlacementFinderClient'

const h = vi.hoisted(() => ({ findPlacements: vi.fn(), saveAsApplicant: vi.fn() }))
vi.mock('../actions', () => ({
  findPlacements: h.findPlacements,
  saveAsApplicant: h.saveAsApplicant,
  loadCrewExperienceBands: vi.fn(),
}))
vi.mock('../PlacementMap.dynamic', () => ({
  PlacementMapDynamic: ({ onMapClick }: { onMapClick?: (lat: number, lng: number) => void }) => (
    <button type="button" onClick={() => onMapClick?.(14.6, 121.1)}>test map</button>
  ),
}))
vi.mock('../SiteCard', () => ({ SiteCard: () => null }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2027-01-02' }))

const site = (id: string) => ({
  detachmentId: id, name: `Test Site ${id}`, clusterKey: id, clusterMemberNames: [], need: { need: 1 },
})
const answer = (lat: number, lng: number, siteId: string) => ({
  ok: true, origin: { lat, lng, label: 'Test place', precision: 'manual' }, sites: [site(siteId)], searchedGuardYears: null,
})

describe('PlacementFinderClient: saving while a search runs', () => {
  it('cannot save until the new search answers, and keeps what was typed', async () => {
    h.findPlacements.mockResolvedValueOnce(answer(14.5, 121.0, 'old'))
    h.saveAsApplicant.mockResolvedValue({ error: 'stop here' }) // an error keeps the page from navigating
    render(<PlacementFinderClient canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Find placements' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save as applicant…' }))
    fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Testfirst' } })
    fireEvent.change(screen.getByPlaceholderText('Last name'), { target: { value: 'Testlast' } })
    const create = screen.getByRole('button', { name: 'Create applicant' })
    await waitFor(() => expect(create).toBeEnabled())

    let finish!: (value: unknown) => void
    h.findPlacements.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin to map' }))
    fireEvent.click(screen.getByRole('button', { name: 'test map' }))

    expect(create).toBeDisabled()
    expect(create).toHaveTextContent('Finding nearby sites…')
    fireEvent.click(create)
    expect(h.saveAsApplicant).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('First name')).toHaveValue('Testfirst')
    expect(screen.getByPlaceholderText('Last name')).toHaveValue('Testlast')

    await act(async () => finish(answer(14.6, 121.1, 'new')))
    await waitFor(() => expect(create).toBeEnabled())
    fireEvent.click(create)
    await waitFor(() => expect(h.saveAsApplicant).toHaveBeenCalledTimes(1))
    expect(h.saveAsApplicant).toHaveBeenCalledWith(expect.objectContaining({
      origin: { lat: 14.6, lng: 121.1, precision: 'manual' },
      matched: [site('new')],
    }))
  })
})
