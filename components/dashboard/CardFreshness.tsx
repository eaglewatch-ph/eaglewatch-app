// components/dashboard/CardFreshness.tsx
// Client island that displays a card's last-fetched timestamp with a freshness
// color that ages in real time. Mounted by CardShell when asOfMs is provided.
'use client'

import { useEffect, useState } from 'react'
import { freshnessFor, type Freshness } from '@/lib/dashboard/freshness'
import { formatPhtRelative } from '@/lib/datetime/pht'

const COLORS: Record<Freshness, string> = {
  fresh: 'text-green-600',
  stale: 'text-amber-600',
  outdated: 'text-red-600',
}

export function CardFreshness({
  asOfMs,
  initialNowMs,
}: {
  asOfMs: number
  // Server-computed (CardShell, the nearest server component) — never seed
  // from Date.now() here, or the server HTML and the device clock can
  // disagree and fail hydration. The interval below still ticks live.
  initialNowMs: number
}) {
  const [now, setNow] = useState<number>(() => initialNowMs)
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(i)
  }, [])
  const f = freshnessFor(asOfMs, now)
  // freshnessFor takes ms (verified lib/dashboard/freshness.ts:10).
  // formatPhtRelative takes UNIX SECONDS (verified lib/datetime/pht.ts:42).
  return (
    <span
      data-testid="card-freshness"
      className={`absolute bottom-1.5 right-2 text-[9px] ${COLORS[f]}`}
    >
      {formatPhtRelative(Math.floor(asOfMs / 1000), Math.floor(now / 1000))}
    </span>
  )
}
