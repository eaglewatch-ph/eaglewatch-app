// Live-updating heroNum for the Pending Guard Requests card. Subscribes to
// useDashboardRealtime() and adjusts the count when guard_requests INSERT
// (status in pending/flagged) or UPDATE (status transitions out of those).
// Renders the same typography + severity-color treatment that CardShell's
// default heroNum branch uses, so visually swapping in this slot is
// indistinguishable from the static version on first render.
//
// Note: this is a CLIENT component instance passed via CardShell's
// `heroSlot` prop from the (Server Component) parent card. The parent passes
// only serializable props (initialCount: number) — no function-as-prop, no
// render-prop children — so the Server→Client boundary stays clean.
'use client'

import { useEffect, useState } from 'react'
import { useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'

type Props = {
  initialCount: number
}

function colorFor(count: number): string {
  if (count >= 30) return 'text-red-600'
  if (count >= 10) return 'text-amber-600'
  return 'text-gray-400'
}

export function PendingGuardRequestsLiveCount({ initialCount }: Props) {
  const [count, setCount] = useState<number>(initialCount)
  const { latestGuardRequestEvent } = useDashboardRealtime()

  useEffect(() => {
    if (!latestGuardRequestEvent) return
    const row = latestGuardRequestEvent.row
    if (latestGuardRequestEvent.type === 'insert') {
      setCount((c) => c + 1)
    } else if (
      latestGuardRequestEvent.type === 'update' &&
      !['pending', 'flagged'].includes(row.status)
    ) {
      setCount((c) => Math.max(0, c - 1))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestGuardRequestEvent?.seq])

  return (
    <div className={`text-2xl font-bold tabular-nums leading-none ${colorFor(count)}`}>
      {count}
    </div>
  )
}
