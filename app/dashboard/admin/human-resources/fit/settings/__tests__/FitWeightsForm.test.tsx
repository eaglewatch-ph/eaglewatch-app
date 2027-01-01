import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { DEFAULT_FIT_WEIGHTS } from '@/lib/fit/weights'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// The failure caught: a dropped connection during Save or the address look-up left no message at all (the rejection
// went to the error boundary and took the typed weights with it).
const m = vi.hoisted(() => ({ save: vi.fn(), pool: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('../actions', () => ({ saveFitWeights: m.save, geocodeAssignablePool: m.pool }))

import { FitWeightsForm } from '../FitWeightsForm'

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('Guard Fit weights form', () => {
  it('says a rejected save may have gone through, keeps the sliders and re-reads once', async () => {
    m.save.mockRejectedValue(new Error('socket hang up'))
    render(<FitWeightsForm initial={DEFAULT_FIT_WEIGHTS} canEdit />)
    const slider = screen.getAllByRole('slider')[0]
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    fireEvent.click(screen.getByRole('button', { name: 'Save weights' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Save failed — check your connection and try again. It may already be saved.')
    expect(slider.getAttribute('aria-valuenow')).toBe('36')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'human-resources:fit-weights:save')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  // The failure caught: a slider moved back while the save was still running looked untouched when the saved weights
  // came back, so that newer edit was dropped without a word.
  it('locks the sliders while a save runs', async () => {
    let answer!: (r: { ok: true }) => void
    m.save.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(<FitWeightsForm initial={DEFAULT_FIT_WEIGHTS} canEdit />)
    const slider = screen.getAllByRole('slider')[0]
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    fireEvent.click(screen.getByRole('button', { name: 'Save weights' }))
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    expect(slider.getAttribute('aria-valuenow')).toBe('36')
    await act(async () => answer({ ok: true }))
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    expect(slider.getAttribute('aria-valuenow')).toBe('35')
  })

  // A rejected save may have committed, so a re-read is owed: a later answer that revalidates nothing must not drop it.
  it.each([
    ['an address look-up', 'Find home addresses'],
    ['a refused save', 'Save weights'],
  ])('still re-reads after a rejected save when %s answers next', async (_, button) => {
    const ping = stubPing({ reachable: false })
    m.save.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValue({ error: "Couldn't save the weights. Try again." })
    m.pool.mockResolvedValue({ ok: true, processed: 0, succeeded: 0, remaining: 0 })
    render(<FitWeightsForm initial={DEFAULT_FIT_WEIGHTS} canEdit />)
    fireEvent.keyDown(screen.getAllByRole('slider')[0], { key: 'ArrowRight' })
    const save = screen.getByRole('button', { name: 'Save weights' })
    fireEvent.click(save)
    await waitFor(() => expect(save).toHaveProperty('disabled', false))
    expect(m.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('says a rejected address look-up did not finish', async () => {
    m.pool.mockRejectedValue(new Error('socket hang up'))
    render(<FitWeightsForm initial={DEFAULT_FIT_WEIGHTS} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: /geocode candidate pool|find home addresses/i }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Address look-up failed — check your connection and try again.')
    expect(alert.textContent).not.toContain('socket hang up')
  })
})
