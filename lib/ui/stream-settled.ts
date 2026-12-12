// lib/ui/stream-settled.ts
//
// `await whenStreamSettled()` before a Server Action that a component fires
// on its own — on mount, or from a realtime event or timer that can land
// while the page is still loading.
//
// Why: the first load of a dashboard page streams. Parts still loading on the
// server arrive later as <div hidden id="S:N"> and are swapped in by React's
// inline script. A Server Action dispatch goes through the App Router, so it
// re-renders the tree from the root; any boundary whose HTML has not arrived
// yet is then rendered on the client instead, and when the server's copy lands
// it stays parked in the hidden div — every id in it exists twice (Playwright:
// "resolved to 2 elements"). Waiting for the stream to settle avoids that
// window. Clicks never need this: by the time a person clicks, it has passed.
//
// A read that runs on mount is better off as a route + fetch (see
// app/api/offline/*), which never touches the router; this helper is for the
// calls that must stay Server Actions, such as replaying queued writes.

/** Upper bound: a boundary that is never revealed must not hold work forever. */
const MAX_WAIT_MS = 10_000

let settled = false

function isSettled(): boolean {
  return document.readyState !== 'loading' && document.querySelector('div[hidden][id^="S:"]') === null
}

/**
 * Resolves once the initial HTML stream has fully arrived and every streamed
 * part has been revealed (or after MAX_WAIT_MS). Instant on the server, on
 * every later call once settled, and after any client-side navigation.
 */
export function whenStreamSettled(): Promise<void> {
  if (settled || typeof document === 'undefined') return Promise.resolve()
  if (isSettled()) {
    settled = true
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      settled = true
      observer.disconnect()
      document.removeEventListener('readystatechange', check)
      clearTimeout(timer)
      resolve()
    }
    function check() {
      if (isSettled()) finish()
    }
    const observer = new MutationObserver(check)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    document.addEventListener('readystatechange', check)
    const timer = setTimeout(finish, MAX_WAIT_MS)
  })
}

/** Test seam: forget that this page already settled. */
export function resetStreamSettledForTests(): void {
  settled = false
}
