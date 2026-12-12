import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// The record action does not revalidate for RecordArrivalModal (it passes
// revalidate: false), so the roster cell must router.refresh() on success or
// the pill stays "pending" after a relayed record. The refresh is probed first (useSafeRefresh), so it lands a few microtasks after the click.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/components/arrival-soundoff/ArrivalStatusPill', () => ({ default: () => null }))
vi.mock('@/components/arrival-soundoff/RecordArrivalModal', () => ({
  default: ({ onRecorded }: { onRecorded: () => void }) => <button onClick={onRecorded}>stub: recorded</button>,
}))

import ArrivalCell from '../ArrivalCell'

describe('ArrivalCell', () => {
  beforeEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); refresh.mockReset(); stubPing() })

  it('refreshes the roster when the relayed record succeeds', async () => {
    render(
      <ArrivalCell
        arrival={{ movementId: 'ao-1', status: { state: 'pending' } as never }}
        guardName="Juan Cruz"
      />,
    )
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'stub: recorded' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
