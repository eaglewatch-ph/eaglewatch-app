// @vitest-environment jsdom
// A failed search must not leave the previous search's sites saveable under the new pin.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const { findPlacements } = vi.hoisted(() => ({ findPlacements: vi.fn() }))

vi.mock('../actions', () => ({ findPlacements, saveAsApplicant: vi.fn(), loadCrewExperienceBands: vi.fn() }))
vi.mock('../PlacementMap.dynamic', () => ({
  PlacementMapDynamic: ({ origin, onMapClick }: { origin: { label: string } | null; onMapClick?: (lat: number, lng: number) => void }) => (
    <div>
      <span>Map origin: {origin?.label ?? 'none'}</span>
      <button type="button" onClick={() => onMapClick?.(14.6, 121.1)}>Click map</button>
    </div>
  ),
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
})
