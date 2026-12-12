import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

// Synthetic data only. The boundary's job: a failed tab keeps the heading and tabs (it renders inside the layout) and gives a way back.
const safeRefresh = vi.fn()
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))
vi.mock('@/lib/use-chunk-recovery', () => ({ useChunkRecovery: () => 'surface' }))

import StatisticsError from '../error'

afterEach(() => {
  cleanup()
  safeRefresh.mockReset()
})

describe('statistics error boundary', () => {
  it('shows the load-failed alert; Retry resets the boundary only once the refresh has run (a reset first re-catches the stale error and needs a second click)', () => {
    const reset = vi.fn()
    render(<StatisticsError error={new Error('boom')} reset={reset} />)
    expect(screen.getByText(/Couldn.t load these statistics/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(reset).not.toHaveBeenCalled()
    const opts = safeRefresh.mock.calls[0][0] as { startTransition: unknown; onRefreshed: () => void }
    expect(typeof opts.startTransition).toBe('function')
    opts.onRefreshed()
    expect(reset).toHaveBeenCalledTimes(1)
  })
})
