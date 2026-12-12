// app/dashboard/settings/__tests__/refreshGate.tsx
// Test helper: makes `router.refresh()` observable. Next's refresh dispatches a state update inside a transition that suspends until the server
// payload arrives; <RefreshGate /> and holdRefresh() reproduce that, so a form's `pending` flag stays true until the test releases the refresh.
import { Suspense, startTransition, use, useState } from 'react'

const settled = Object.assign(Promise.resolve(), { status: 'fulfilled' as const, value: undefined })
let setGate: ((p: Promise<void>) => void) | null = null

function Gate() {
  const [p, setP] = useState<Promise<void>>(settled)
  setGate = setP
  use(p)
  return null
}

/** Render next to the form under test (inside the same tree) so a held refresh has something to suspend. */
export function RefreshGate() {
  return <Suspense fallback={null}><Gate /></Suspense>
}

/**
 * The next call of `refresh` suspends (in a transition, as Next does) until the returned release function is called. `apply` runs in that same
 * transition, so the fresh props it sets reach the form together with the end of the refresh, as they do in the app.
 */
export function holdRefresh(refresh: { mockImplementationOnce: (fn: () => void) => unknown }, apply?: () => void): () => void {
  let release!: () => void
  const held = new Promise<void>((r) => { release = r })
  refresh.mockImplementationOnce(() => { startTransition(() => { setGate!(held); apply?.() }) })
  return release
}
