'use client'

import { useEffect, useState } from 'react'
import { formatNudgedAgo } from './lib/nudge-throttle'

/** Amber "🔔 Nudged Xh ago" chip. First paint renders the static prefix only
 *  (hydration-safe); the relative suffix fills in on mount (truly client-computed).
 *  `title` carries the absolute time + who, computed by the parent. */
export function NudgedAgoChip({ at, title }: { at: string; title?: string }) {
  const [ago, setAgo] = useState('')
  useEffect(() => { setAgo(formatNudgedAgo(at, Date.now())) }, [at])
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 ring-1 ring-amber-200"
    >
      🔔 Nudged{ago ? ` ${ago}` : ''}
    </span>
  )
}
