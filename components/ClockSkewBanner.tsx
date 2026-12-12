'use client'

// components/ClockSkewBanner.tsx
//
// Guards file sound-offs / DTR entries / `date_submitted` defaults from a
// phone whose clock is simply wrong — a confirmed (not just anchor-derived,
// see lib/datetime/today-context.tsx) skew over
// lib/datetime/skew.ts:SKEW_WARN_MS (5 min). Mounted once in
// app/dashboard/layout.tsx right after <OfflineBanner />, so it shows on
// every /dashboard page for every role.

import { useEffect, useState } from 'react'
import { useConfirmedClockSkewMs } from '@/lib/datetime/today-context'
import { skewSeverity, formatSkewMessage } from '@/lib/datetime/skew'
import { readStorage, writeStorage } from '@/lib/safe-storage'

const DISMISSED_KEY = 'ew:clock-skew-dismissed'

export function ClockSkewBanner() {
  const offsetMs = useConfirmedClockSkewMs()
  const [dismissed, setDismissed] = useState(false)

  // Read in an EFFECT, not during render: SSR/first hydration never has a
  // confirmed offset yet anyway (it needs a live fetch), but the storage read
  // itself must still happen post-mount — reading sessionStorage during
  // render would disagree between server and client and risk a hydration
  // mismatch, the same trap lib/safe-storage.ts's other callers avoid.
  useEffect(() => {
    setDismissed(readStorage(DISMISSED_KEY, 'session') === '1')
  }, [])

  if (offsetMs == null) return null
  if (skewSeverity(offsetMs) !== 'warn') return null
  if (dismissed) return null

  const { duration, direction } = formatSkewMessage(offsetMs)

  function dismiss() {
    writeStorage(DISMISSED_KEY, '1', 'session')
    setDismissed(true)
  }

  return (
    <div
      role="status"
      className="sticky top-0 z-50 flex items-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-1.5 text-xs font-medium text-amber-900"
    >
      <span className="flex-1">
        This device&rsquo;s clock is <strong>{duration} {direction}</strong>. Set it to automatic time so
        your sound-offs and dates are right.
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss clock skew warning"
        className="shrink-0 rounded px-2 py-1 font-semibold underline underline-offset-2 hover:bg-amber-100"
      >
        Dismiss
      </button>
    </div>
  )
}

export default ClockSkewBanner
