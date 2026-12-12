import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TransportMixCard } from '../TravelStatsBlock'
import { TRAVEL_BANDS, TRAVEL_GRADES } from '@/lib/accessibility/travel-bands'
import type { TravelStats } from '@/lib/accessibility/travel-stats'

const bands = (over: Record<string, number>) => Object.fromEntries(TRAVEL_GRADES.map((g) => [g, over[g] ?? 0]))
const stats = { transportMix: [{ mode: 'Motorcycle', count: 5, bands: bands({ A: 3, B: 2 }) }] } as unknown as TravelStats

// Failure caught: the Mode of transport bars had no key (only a hover "A: 12"), so staff could not tell what a segment's colour or width meant (owner 2026-11-24).
describe('TransportMixCard legend', () => {
  it('lists the 6 band labels and spells each segment out as "<band>: N guards (P%)"', () => {
    render(<TransportMixCard stats={stats} />)
    const legend = screen.getByRole('list', { name: 'Travel-time bands' })
    expect(legend.textContent).toBe(TRAVEL_BANDS.map((b) => b.label).join(''))
    expect(screen.getByRole('img', { name: '≤ 30 min: 3 guards (60%)' })).toBeTruthy()
    expect(screen.getByRole('img', { name: '≤ 1 h: 2 guards (40%)' })).toBeTruthy()
  })
})
