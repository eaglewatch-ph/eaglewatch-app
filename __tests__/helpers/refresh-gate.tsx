// Shared test helper: a "slow server" for code that refreshes through useSafeRefresh() with its own `startTransition` (lib/ui/safe-refresh.ts).
//
// The `router.refresh` mock, armed by `holdNextRefresh(refresh)`, suspends a sibling inside <RefreshGate> until `release()`. A suspended
// update made INSIDE the caller's transition keeps that transition (its `isPending`) open; made outside it (a refresh issued after an await, without
// the `startTransition` option) it does not. So a lock that must hold until the refreshed rows land stays disabled here only when the component
// awaits `safeRefresh({ startTransition })`. Pattern from TapToRefreshBanner.pending.test.tsx / TrashClient.refresh-pending.test.tsx.
//
//   const refresh = vi.hoisted(() => vi.fn())
//   vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
//   beforeEach(() => { stubPing() }); afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
//   render(<RefreshGate><Component /></RefreshGate>)
//   const gate = holdNextRefresh(refresh)
//   …click…; await gate.started()      // the refresh was issued, its rows have not landed
//   expect(lock).toBeDisabled()
//   await gate.release()               // the rows land
//   await waitFor(() => expect(lock).toBeEnabled())
import { Suspense, use, useState, type ReactNode } from 'react'
import { act, waitFor } from '@testing-library/react'
import { expect, type Mock } from 'vitest'

let hold: () => () => void = () => () => {}

function Rows() {
  const [gate, setGate] = useState<Promise<void> | null>(null)
  hold = () => {
    let release!: () => void
    setGate(new Promise<void>((resolve) => { release = resolve }))
    return release
  }
  if (gate) use(gate)
  return null
}

export function RefreshGate({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense fallback={<p>loading rows</p>}><Rows /></Suspense>
      {children}
    </>
  )
}

/** The NEXT `refresh()` call suspends the gate until `release()`. Call it before the click that triggers the refresh. */
export function holdNextRefresh(refresh: Mock) {
  let release: () => void = () => {}
  refresh.mockImplementationOnce(() => { release = hold() })
  return {
    /** Resolves once the refresh was issued (probe passed), then lets React start the held transition. */
    started: async (times = 1) => {
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(times))
      await act(async () => { await Promise.resolve() })
    },
    /** The refreshed rows land. */
    release: () => act(async () => { release() }),
  }
}
