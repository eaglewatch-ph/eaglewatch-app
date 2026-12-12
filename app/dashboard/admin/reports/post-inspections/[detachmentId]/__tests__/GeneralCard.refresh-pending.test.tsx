import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import type { InspectionConfig } from '@/lib/post-inspections/types'

// A successful save repaints through the safe refresh, which probes /api/public/ping first. The card's `pending`
// is the only input lock and config.updated_at is the concurrency token: until the refreshed props land the token
// is stale, so a second save in the window would conflict (and re-arm the reseed that wipes unsaved drafts).
// The inputs and Save buttons must therefore stay disabled until the probe + refresh have settled.
const { update, refresh } = vi.hoisted(() => ({ update: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../actions', () => ({ updateInspectionConfig: update }))

import GeneralCard from '../GeneralCard'

const CONFIG: InspectionConfig = {
  id: 'cfg-1', detachment_id: 'det-1', enabled: false, target_pct: 80,
  distance_threshold_m: 200, backfill_min_count: 5, backfill_window_min: 20, backfill_near_end_min: 45,
  round_windows_rev: 7,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
}

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('GeneralCard — success path holds pending until the safe refresh settles', () => {
  it('inputs and Save stay disabled while the ping is in flight; a second save cannot fire with the old token', async () => {
    let answerPing: () => void = () => {}
    const pingFetch = vi.fn(() => new Promise<Response>((resolve) => {
      answerPing = () => resolve({ ok: true, status: 204 } as Response)
    }))
    vi.stubGlobal('fetch', pingFetch)
    update.mockResolvedValue({ ok: true })
    render(<GeneralCard config={CONFIG} canEdit />)
    const target = screen.getByLabelText('Compliance target %')
    fireEvent.change(target, { target: { value: '90' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    // The action has returned ok; the probe has not answered, so nothing is refreshed and the token is still the old one.
    await waitFor(() => expect(pingFetch).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
    expect(target).toBeDisabled()
    expect(screen.getByLabelText('Distance (m)')).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Save' })[0]).toBeDisabled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
    expect(update).toHaveBeenCalledTimes(1)
    // The probe answers: the refresh runs, then the lock lifts.
    answerPing()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(target).toBeEnabled())
  })
})
