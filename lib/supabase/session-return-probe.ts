'use client'

// Session check on return from the background.
//
// A phone that was backgrounded for a while can come back with supabase-js's auth lock stuck (getSession() never
// settles, see auth-lock-health.ts). Without this the guard only finds out when an upload stalls. So when the page
// becomes visible after being hidden for VISIBILITY_PROBE_MIN_HIDDEN_MS we run ONE time-boxed getSession():
//  - it refreshes an expired / near-expiry token by itself, so we deliberately do NOT call refreshSession()
//    (a second refresh could trip refresh-token reuse detection and sign the guard out);
//  - offline: no probe at all (a refresh cannot finish without a network, so a timeout would prove nothing); and a
//    'slow' answer (offline at the deadline) is not a hang either. A probe that was skipped, or ended 'slow', because the
//    phone was offline runs once when the 'online' event fires while the tab is visible (a guard who reopens the app in a
//    dead spot and gets signal back with the tab still open would otherwise never be probed). An 'online' event while the
//    tab is hidden does nothing and leaves the probe owed: it runs on the next return to visible, however short the hide;
//  - a token due for a refresh is given auth-js's refresh budget (REFRESH_BUDGET_MS, ~30 s) before a pending getSession
//    counts as a hang, so an expired token behind a stuck lock is still found;
//  - a timeout means the lock is stuck: uploads skip straight to the server token (noteSessionTimedOut) and the
//    reload banner appears BEFORE the guard tries to upload;
//  - success (or a null session on a signed-out page) needs nothing.
// Single flight: a second return while a probe is still running does nothing. No storage (hard rule h11).

import { useEffect } from 'react'
import { createClient } from '@/lib/supabase/client'
import { GET_SESSION_TIMEOUT_MS, getSessionTimeBoxed, noteAuthLockHang } from '@/lib/supabase/auth-lock-health'
import { noteSessionTimedOut } from '@/lib/storage/upload-token-client'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery } from '@/lib/monitoring/report-upload-recovery'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'
import { isOnline } from '@/lib/offline/use-online-status'

/** Hidden at least this long before a return triggers a probe (shorter hides never lose the lock in practice). */
export const VISIBILITY_PROBE_MIN_HIDDEN_MS = 30_000

let probing = false
// A probe could not run, or proved nothing, because the phone was offline: run it once when the connection returns.
let pendingOnline = false

/** One time-boxed getSession(); a timeout opens the upload skip window and shows the reload banner. Never throws. */
export async function probeSessionOnReturn(): Promise<void> {
  if (probing) return
  if (!isOnline()) { pendingOnline = true; return }
  probing = true
  pendingOnline = false // this probe is the one that was owed
  try {
    // No onLateHang: the probe has nothing else to do, so it waits out the refresh budget itself. onTimeout records the
    // hang (at 8 s for a token that is not due, at the budget for one that is); if that same call settles later it was only
    // slow, and the note is withdrawn (the skip window closes with the flag, upload-token-client.ts).
    const got = await getSessionTimeBoxed(createClient(), {
      timeoutMs: GET_SESSION_TIMEOUT_MS,
      onTimeout: () => {
        noteSessionTimedOut()
        const withdraw = noteAuthLockHang('visibility')
        // Constant labels only (hard rule h14).
        addBreadcrumbLazy('upload.token', 'visibility:probe-timeout')
        reportUploadRecovery('visibility_probe_timeout')
        // The same getSession() settled later: it was only slow. Tagged so the timeout tag can be read net of these.
        return () => {
          withdraw()
          reportUploadRecovery('visibility_probe_hang_recovered')
        }
      },
    })
    if (got === 'slow') pendingOnline = true // offline at the deadline: nothing was proved
  } catch {
    /* a probe must never break the page */
  } finally {
    probing = false
  }
  // It ended 'slow' but the signal is already back (it returned while the probe waited, so its 'online' event found the
  // latch held): go again now (a hidden tab waits for its next return instead). A repeat can only end 'slow' by going offline again, which waits for the next event.
  if (pendingOnline && isOnline() && document.visibilityState === 'visible') await runDeferredProbe()
}

async function runDeferredProbe(): Promise<void> {
  if (!pendingOnline || probing) return
  pendingOnline = false
  await probeSessionOnReturn()
}

/** Mount once per shell (AuthLockHangBanner does): probes on every long-enough return to the tab. */
export function useSessionProbeOnReturn(): void {
  useEffect(() => {
    let hiddenAt: number | null = null
    const stopVisibility = onPageVisibilityChange((state) => {
      if (state === 'hidden') { hiddenAt = Date.now(); return }
      const wasHiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt
      hiddenAt = null
      // A probe owed from an offline spell runs on this return whatever the hide length (its 'online' event may have
      // fired while hidden, when it deliberately did nothing).
      if (pendingOnline && isOnline()) void runDeferredProbe()
      else if (wasHiddenFor >= VISIBILITY_PROBE_MIN_HIDDEN_MS) void probeSessionOnReturn()
    })
    const onOnline = () => {
      // A hidden tab gets no probe (a backgrounded phone may throttle it and a result nobody sees is wasted); the owed
      // probe stays pending for the next return to visible.
      if (document.visibilityState !== 'visible') return
      void runDeferredProbe()
    }
    window.addEventListener('online', onOnline)
    return () => {
      stopVisibility()
      window.removeEventListener('online', onOnline)
    }
  }, [])
}

/** Test seam: forget an in-flight probe. */
export function _resetSessionProbeForTests(): void {
  probing = false
  pendingOnline = false
}
