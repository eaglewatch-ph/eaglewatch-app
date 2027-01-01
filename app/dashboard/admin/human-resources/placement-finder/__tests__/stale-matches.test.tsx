// @vitest-environment jsdom
// A failed search must not leave the previous search's sites saveable under the new pin.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const { findPlacements, saveAsApplicant, mapSites } = vi.hoisted(() => ({
  findPlacements: vi.fn(),
  saveAsApplicant: vi.fn(),
  mapSites: [] as unknown[],
}))

vi.mock('../actions', () => ({ findPlacements, saveAsApplicant, loadCrewExperienceBands: vi.fn() }))
vi.mock('../PlacementMap.dynamic', () => ({
  PlacementMapDynamic: ({ origin, sites, onMapClick }: { origin: { label: string } | null; sites: unknown; onMapClick?: (lat: number, lng: number) => void }) => {
    mapSites.push(sites)
    return (
      <div>
        <span>Map origin: {origin?.label ?? 'none'}</span>
        <button type="button" onClick={() => onMapClick?.(14.6, 121.1)}>Click map</button>
      </div>
    )
  },
}))
vi.mock('../SiteCard', () => ({ SiteCard: ({ site }: { site: { name: string } }) => <div>{site.name}</div> }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-12-31' }))

import { PlacementFinderClient } from '../PlacementFinderClient'

afterEach(cleanup)

const found = {
  origin: { lat: 14.5, lng: 121, label: 'Sample Street', precision: 'street' },
  sites: [{ detachmentId: 'det-1', name: 'Sample Site', clusterMemberNames: ['Sample Site'], need: { need: 1 }, screening: null }],
  searchedGuardYears: null,
}
const field = (placeholder: string) => screen.getByPlaceholderText<HTMLInputElement>(placeholder)

describe('PlacementFinderClient', () => {
  it('drops the previous matches when the next search cannot load', async () => {
    findPlacements.mockResolvedValueOnce(found)
    findPlacements.mockResolvedValueOnce({ error: "Couldn't load the sites. Try again." })
    render(<PlacementFinderClient canEdit />)

    fireEvent.click(screen.getByRole('button', { name: 'Find placements' }))
    await screen.findByText('Sample Site')
    fireEvent.click(screen.getByRole('button', { name: 'Save as applicant…' }))
    screen.getByRole('button', { name: 'Create applicant' })

    fireEvent.click(screen.getByRole('button', { name: 'Pin to map' }))
    fireEvent.click(screen.getByRole('button', { name: 'Click map' }))
    await screen.findByText("Couldn't load the sites. Try again.")

    expect(screen.queryByText('Sample Site')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Create applicant' })).toBeNull()
    screen.getByText('Map origin: Pinned location')
  })

  it('keeps the typed applicant details across a search that cannot load', async () => {
    findPlacements.mockResolvedValueOnce(found)
    findPlacements.mockResolvedValueOnce({ error: "Couldn't load the sites. Try again." })
    findPlacements.mockResolvedValueOnce(found)
    render(<PlacementFinderClient canEdit />)

    fireEvent.click(screen.getByRole('button', { name: 'Find placements' }))
    await screen.findByText('Sample Site')
    fireEvent.click(screen.getByRole('button', { name: 'Save as applicant…' }))
    fireEvent.change(field('First name'), { target: { value: 'Testfirst' } })
    fireEvent.change(field('Last name'), { target: { value: 'Testlast' } })
    fireEvent.change(field('Contact number'), { target: { value: '000-0000' } })

    fireEvent.click(await screen.findByRole('button', { name: 'Find placements' }))
    await screen.findByText("Couldn't load the sites. Try again.")
    expect(screen.queryByRole('button', { name: 'Create applicant' })).toBeNull()

    fireEvent.click(await screen.findByRole('button', { name: 'Find placements' }))
    await screen.findByText('Sample Site')
    expect(field('First name').value).toBe('Testfirst')
    expect(field('Last name').value).toBe('Testlast')
    expect(field('Contact number').value).toBe('000-0000')
  })

  // FAILS IF each key press gives the map a new list: it then refits and loses the view the user set.
  it('hands the map the same list of sites while applicant details are typed', async () => {
    findPlacements.mockResolvedValueOnce(found)
    render(<PlacementFinderClient canEdit />)

    fireEvent.click(screen.getByRole('button', { name: 'Find placements' }))
    await screen.findByText('Sample Site')
    fireEvent.click(screen.getByRole('button', { name: 'Save as applicant…' }))
    const before = mapSites.at(-1)
    fireEvent.change(field('First name'), { target: { value: 'Testfirst' } })

    expect(mapSites.at(-1)).toBe(before)
  })

  // FAILS IF the applicant is saved with an address typed for a place other than the saved coordinates.
  it('saves a dropped pin without the address typed for another place', async () => {
    findPlacements.mockResolvedValueOnce({ ...found, origin: { ...found.origin, label: 'Typed Sample Address' } })
    findPlacements.mockResolvedValueOnce({ ...found, origin: { lat: 14.6, lng: 121.1, label: 'Pinned location', precision: 'manual' } })
    saveAsApplicant.mockResolvedValueOnce({ error: 'x' })
    render(<PlacementFinderClient canEdit />)

    fireEvent.change(field('Street, City — e.g. Ayala Ave, Makati'), { target: { value: 'Typed Sample Address' } })
    fireEvent.click(screen.getByRole('button', { name: 'Find placements' }))
    await screen.findByText('Sample Site')
    fireEvent.click(screen.getByRole('button', { name: 'Pin to map' }))
    fireEvent.click(screen.getByRole('button', { name: 'Click map' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save as applicant…' }))
    fireEvent.change(field('First name'), { target: { value: 'Testfirst' } })
    fireEvent.change(field('Last name'), { target: { value: 'Testlast' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Create applicant' }))
    await screen.findByText('x')

    expect(saveAsApplicant).toHaveBeenCalledWith(expect.objectContaining({
      address_text: 'Pinned location',
      origin: { lat: 14.6, lng: 121.1, precision: 'manual' },
    }))
  })
})
