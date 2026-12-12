// components/guard-requests/forms/__tests__/DetachmentDetailsPanel.test.tsx
//
// The three snapshot kinds the decision-support panel renders (sub-detachments spec §8 / §4):
//   own         → tiles + the "If this request is approved" projection (and the pool label)
//   pooled      → "Pooled with {main}" and NO tiles / projection (the viewer cannot see the main)
//   unavailable → the explicit "projections are unavailable" copy, never zero tiles
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { DetachmentSnapshot } from '@/lib/guard-requests/decision-support-pure'

const fetchSnap = vi.fn<(...a: unknown[]) => Promise<DetachmentSnapshot>>()
vi.mock('@/lib/guard-requests/decision-support-actions', () => ({
  fetchDetachmentSnapshot: (...a: unknown[]) => fetchSnap(...a),
  fetchCoincidingRequests: async () => [],
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))

import DetachmentDetailsPanel from '../shared/DetachmentDetailsPanel'

const props = { detachmentId: 'd1', startDate: '2026-10-12', endDate: '2026-10-12', subjectGuardId: 'g1' }

beforeEach(() => fetchSnap.mockReset())

describe('DetachmentDetailsPanel — snapshot kinds', () => {
  it('own: pool label, tiles and the projection', async () => {
    fetchSnap.mockResolvedValue({
      kind: 'own', poolLabel: 'Pooled: Main HQ + 1 sub', onDutyCount: 9, neededToday: 8, cushion: 1, relieversNeeded: 1,
      dowReductions: 0, requiredRegularWeek: 8, workRestRatio: 4, currentMddbdo: 5.3, relieversExcess: 0,
    })
    render(<DetachmentDetailsPanel {...props} />)
    expect(await screen.findByText('Pooled: Main HQ + 1 sub')).toBeTruthy()
    expect(screen.getByText('Current MDDBDO')).toBeTruthy()
    expect(screen.getByText('Expected lacking relievers')).toBeTruthy()
  })

  it('no ratio on the main (K 0): the reliever figures read "—", never "+N excess"', async () => {
    fetchSnap.mockResolvedValue({
      kind: 'own', poolLabel: null, onDutyCount: 9, neededToday: 8, cushion: 1, relieversNeeded: 0,
      dowReductions: 0, requiredRegularWeek: 8, workRestRatio: 0, currentMddbdo: null, relieversExcess: 1,
    })
    render(<DetachmentDetailsPanel {...props} />)
    expect(await screen.findByText(/K=—/)).toBeTruthy()
    expect(screen.queryByText(/excess/)).toBeNull()
    expect(screen.getByText('Relievers').nextElementSibling?.textContent).toBe('—')
    expect(screen.getByText('Expected lacking relievers').nextElementSibling?.textContent).toBe('—')
  })

  it('pooled: "Pooled with {main}" and no tiles or projection', async () => {
    fetchSnap.mockResolvedValue({ kind: 'pooled', mainName: 'Main HQ' })
    render(<DetachmentDetailsPanel {...props} />)
    expect(await screen.findByText(/Pooled with Main HQ — the staffing projection is on the main detachment\./)).toBeTruthy()
    expect(screen.queryByText('Current MDDBDO')).toBeNull()
    expect(screen.queryByText('On Day-off')).toBeNull()
    expect(screen.queryByText(/If this request is approved/)).toBeNull()
  })

  it('unavailable: explicit copy, no zero tiles, no projection', async () => {
    fetchSnap.mockResolvedValue({ kind: 'unavailable' })
    render(<DetachmentDetailsPanel {...props} />)
    expect(await screen.findByText('No staffing snapshot for this date yet — projections are unavailable.')).toBeTruthy()
    expect(screen.queryByText('Current MDDBDO')).toBeNull()
    expect(screen.queryByText('On Day-off')).toBeNull()
    expect(screen.queryByText(/If this request is approved/)).toBeNull()
  })

  // Catches: a transient load failure leaving the guard's form without the staffing context until the whole page is reloaded.
  it('a load failure shows Try again; clicking it runs the load again and shows the data', async () => {
    fetchSnap.mockRejectedValueOnce(new Error('network down'))
    fetchSnap.mockResolvedValue({ kind: 'unavailable' })
    render(<DetachmentDetailsPanel {...props} />)
    expect(await screen.findByText(/Loading the detachment context failed/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No staffing snapshot for this date yet — projections are unavailable.')).toBeTruthy()
    expect(fetchSnap).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})
