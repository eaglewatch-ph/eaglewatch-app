// components/dashboard/RealtimeOfflinePill.tsx
'use client'

import { useEffect, useRef, useState } from 'react'
import { useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const DEBOUNCE_MS = 10_000 // don't alarm on transient WebSocket blips

export function RealtimeOfflinePill() {
  const { connectionStatus, retry } = useDashboardRealtime()

  // Track when we entered an unhealthy state, locally. Reset on recovery.
  const unhealthySinceRef = useRef<number | null>(null)
  const [, force] = useState(0)

  const unhealthy = connectionStatus === 'reconnecting' || connectionStatus === 'offline'

  useEffect(() => {
    if (unhealthy) {
      if (unhealthySinceRef.current === null) unhealthySinceRef.current = Date.now()
      // Tick once per second so the debounce threshold is re-evaluated.
      const t = setInterval(() => force((n) => n + 1), 1000)
      return () => clearInterval(t)
    }
    unhealthySinceRef.current = null
  }, [unhealthy])

  // Healthy ('open') or brief initial 'connecting' → render nothing.
  if (!unhealthy) return null

  const since = unhealthySinceRef.current
  const duration = since == null ? 0 : Date.now() - since
  if (duration < DEBOUNCE_MS) return null // 10s debounce — quiet on jitter

  return (
    <button
      type="button"
      onClick={retry}
      className={cn('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800 hover:bg-red-200', TAP_MD)}
      title="Click to retry realtime connection"
    >
      <span className="inline-block w-2 h-2 rounded-full bg-red-500" />
      Realtime offline · polling fallback
    </button>
  )
}
