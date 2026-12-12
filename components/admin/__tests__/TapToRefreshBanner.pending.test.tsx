// @vitest-environment jsdom
// components/admin/__tests__/TapToRefreshBanner.pending.test.tsx
//
// #2184: the pill's pending state must span the whole refresh round trip, not just the probe. router.refresh() and onRefreshed() run inside the
// caller's transition (useSafeRefresh({ startTransition })), so a refresh whose rows have not landed yet keeps the pill up and disabled; the count
// resets together with the fresh rows. The "slow server" is a transition update that suspends until the test lets it through.
import { Suspense, use, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { TapToRefreshBanner } from '../TapToRefreshBanner'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

let startServerRefresh: () => void
let landRows: () => void

function Rows({ gate }: { gate: Promise<void> | null }) {
  if (gate) use(gate)
  return <p>rows</p>
}

function Harness({ Pill }: { Pill: typeof TapToRefreshBanner }) {
  const [count, setCount] = useState(3)
  const [gate, setGate] = useState<Promise<void> | null>(null)
  startServerRefresh = () => setGate(new Promise<void>((resolve) => { landRows = resolve }))
  return (
    <>
      <Pill newCount={count} onRefreshed={() => setCount(0)} noun="case" />
      <Suspense fallback={<p>loading</p>}>
        <Rows gate={gate} />
      </Suspense>
    </>
  )
}

beforeEach(() => {
  cleanup()
  refresh.mockReset()
  refresh.mockImplementation(() => startServerRefresh())
  stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
})

describe.each([
  { name: 'TapToRefreshBanner', Pill: TapToRefreshBanner },
  { name: 'CardRefreshPill', Pill: CardRefreshPill },
] as const)('<$name> pending spans the refresh', ({ Pill }) => {
  it('stays up and disabled, with the count not yet reset, until the refreshed rows land', async () => {
    render(<Harness Pill={Pill} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    // The probe is done and the refresh is in flight: the pill is still there, disabled, old rows still shown.
    expect(screen.getByRole('button')).toBeDisabled()
    expect(screen.getByRole('button').textContent).toContain('3 new cases')
    expect(screen.getByText('rows')).toBeTruthy()
    await act(async () => { landRows() })
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull())
  })
})
