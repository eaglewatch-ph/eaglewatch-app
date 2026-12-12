'use client'
// Fires syncMyEnrollments in the background once per ~12h per browser.
// Deliberately modelled on components/HeartbeatTracker.tsx: mounted once in the
// dashboard layout, throttled through localStorage so reloads and extra tabs
// don't re-fire, best-effort, renders nothing. Keeping this on the client is
// the point — the targeting resolver never touches the server render path of
// a page, so no role pays for it on navigation.
//
// A plain fetch to a route handler, never a Server Action: a Server Action call
// goes through the App Router, and dispatching one while the page is still
// streaming makes React client-render every Suspense boundary that has not been
// revealed yet (app/api/training/enrollment-sync/route.ts has the full story).
import { useEffect } from 'react'

const SYNC_KEY = 'ew:enrollmentSync'
const INTERVAL_MS = 12 * 60 * 60 * 1000
export const ENROLLMENT_SYNC_URL = '/api/training/enrollment-sync'

export default function EnrollmentSync() {
  useEffect(() => {
    try {
      const last = Number(window.localStorage.getItem(SYNC_KEY) ?? 0)
      if (Number.isFinite(last) && Date.now() - last < INTERVAL_MS) return
      // Stamp BEFORE awaiting so two tabs mounting at once fire one call, not
      // two. The server has its own durable throttle, so an over-eager stamp
      // here can only cost a delayed sync, never a duplicate write.
      window.localStorage.setItem(SYNC_KEY, String(Date.now()))
      // READ the body even though nothing uses it: Chromium does not finish a
      // fetch whose body is never consumed (measured against `next start`: it
      // stays in flight indefinitely), which held every page's network-idle
      // open and timed out each e2e spec that waits for `networkidle`.
      void fetch(ENROLLMENT_SYNC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
        .then((res) => res.json())
        .catch(() => {})
    } catch {
      // Swallow — this is best-effort activation, never user-facing. The
      // nightly stuck sweep backfills anyone this misses.
    }
  }, [])

  return null
}
