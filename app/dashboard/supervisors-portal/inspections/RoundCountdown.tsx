'use client'

import { useEffect, useState } from 'react'
import { phtMinuteOfDay, roundStatus } from '@/lib/post-inspections/rounds'
import type { InspectionRoundWindow, InspectionShift } from '@/lib/post-inspections/types'

export default function RoundCountdown({
  windows, shift, initialNowMs,
}: {
  windows: InspectionRoundWindow[]
  shift: InspectionShift
  // Server-computed Date.now() from page.tsx — seeds the countdown so the
  // first client render matches the server HTML (a skewed guard/supervisor
  // phone reading Date.now() directly here would fail hydration).
  initialNowMs: number
}) {
  const [nowMs, setNowMs] = useState(() => initialNowMs)
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const status = roundStatus(windows, shift, phtMinuteOfDay(nowMs))
  if (status.total === 0) return null

  const fmt = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`)
  if (status.current) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-xs font-medium text-blue-700">
        Round {status.current.roundNo} of {status.total} · closes in {fmt(status.current.closesInMin)}
      </span>
    )
  }
  if (status.next) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 border border-gray-200 px-2 py-0.5 text-xs font-medium text-gray-600">
        Round {status.next.roundNo} of {status.total} opens in {fmt(status.next.opensInMin)}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center rounded-full bg-gray-100 border border-gray-200 px-2 py-0.5 text-xs font-medium text-gray-500">
      All {status.total} round windows closed
    </span>
  )
}
