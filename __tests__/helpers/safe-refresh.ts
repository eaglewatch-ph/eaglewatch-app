// Shared test helpers for code that refreshes through useSafeRefresh() (lib/ui/safe-refresh.ts, docs/agent-guide/hard-rules.md#h34).
//
// A converted site no longer calls `router.refresh()` synchronously: it probes /api/public/ping first, so the refresh lands a few microtasks later
// and only when the (stubbed) server answers. An existing test that mocks `next/navigation` and asserts `refresh` was called keeps its mock:
//
//   const refresh = vi.hoisted(() => vi.fn())
//   vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
//   vi.mock('sonner', () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }))   // or the shared mock in ./sonner-mock
//   let ping: ReturnType<typeof stubPing>
//   beforeEach(() => { ping = stubPing() })            // the server answers; stubPing({ reachable: false }) for the offline path
//   afterEach(() => { cleanup(); resetSafeRefresh() })
//   …
//   await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))   // was: expect(refresh).toHaveBeenCalledTimes(1)
//   await settleProbes(); expect(refresh).not.toHaveBeenCalled()  // was: expect(refresh).not.toHaveBeenCalled()
//
// Keep those assertions INLINE in an existing test: the test-integrity guard counts the `expect`s written in the test file, so moving one into
// expectRefreshed / expectNotRefreshed reads as a dropped assertion and forces an owner merge. The wrappers are for new test files only.
import { act, waitFor } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { PING_URL, noteServerReached } from '@/lib/ui/safe-refresh'

export type PingStub = {
  /** The vi.fn behind the stubbed fetch: every call, ping or not. */
  fetch: ReturnType<typeof vi.fn>
  /** How many times the ping route was fetched. */
  pings: () => number
  /** Flip the server up / down for the pings that follow. */
  setReachable: (reachable: boolean) => void
}

const urlOf = (input: unknown): string => (typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : (input as Request | undefined)?.url ?? '')

/**
 * Stubs ONLY `fetch(PING_URL)`: it answers 204 when `reachable` (the default), otherwise rejects like a dropped connection (`TypeError: Failed to
 * fetch`). Every other fetch goes to whatever `fetch` was before the stub, so a test that also fetches its own routes keeps them. Undone by
 * `vi.unstubAllGlobals()` (the usual afterEach). Does not touch `navigator.onLine`: spy on it yourself for the browser-offline path.
 */
export function stubPing(opts: { reachable?: boolean } = {}): PingStub {
  let reachable = opts.reachable ?? true
  const passThrough = globalThis.fetch
  const fetchFn = vi.fn(async (input: unknown, init?: unknown) => {
    if (urlOf(input) === PING_URL) {
      if (reachable) return { ok: true, status: 204 } as Response
      throw new TypeError('Failed to fetch')
    }
    if (!passThrough) throw new TypeError(`fetch is not stubbed for ${urlOf(input)}`)
    return passThrough(input as RequestInfo, init as RequestInit)
  })
  vi.stubGlobal('fetch', fetchFn)
  return {
    fetch: fetchFn,
    pings: () => fetchFn.mock.calls.filter((c) => urlOf(c[0]) === PING_URL).length,
    setReachable: (r) => { reachable = r },
  }
}

/** `await waitFor(() => expect(refresh).toHaveBeenCalledTimes(times))`: the converted site refreshes after its probe, not synchronously. */
export const expectRefreshed = (refresh: unknown, times = 1) => waitFor(() => expect(refresh).toHaveBeenCalledTimes(times))

/** Lets any probe in flight settle (it is a microtask chain over a stubbed fetch). No assertion: the caller asserts inline. */
export async function settleProbes() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

/** Lets any probe in flight settle, then asserts the refresh did not happen. New test files only (see the header). */
export async function expectNotRefreshed(refresh: unknown) {
  await settleProbes()
  expect(refresh).not.toHaveBeenCalled()
}

/**
 * Clears the module-level safe-refresh state a test may leave behind (a dismissed toast, an armed retry, a refresh handed off by an unmounted
 * instance): call it in afterEach AFTER `cleanup()` so the next test starts with nothing owed.
 */
export function resetSafeRefresh() {
  noteServerReached()
}
