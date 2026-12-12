'use client'

// lib/hooks/useRealtimeNewCount.ts
// Counts realtime movement + guard-request events that arrive AFTER mount.
// Extracted from ActivityNudgePill so the activity drawer badge shares the
// exact counting semantics: the first non-null event per source is treated
// as the at-mount baseline (the provider may already hold a pre-mount
// event when this consumer mounts later than the provider) and is NOT
// counted; only higher seq values increment.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'

export function useRealtimeNewCount(): { count: number; reset: () => void } {
  const { latestMovementEvent, latestGuardRequestEvent } = useDashboardRealtime()

  const baselineMovSeq = useRef<number | null>(null)
  const baselineReqSeq = useRef<number | null>(null)
  const [count, setCount] = useState(0)

  useEffect(() => {
    if (latestMovementEvent === null) return
    if (baselineMovSeq.current === null) {
      baselineMovSeq.current = latestMovementEvent.seq
      return
    }
    if (latestMovementEvent.seq > baselineMovSeq.current) {
      baselineMovSeq.current = latestMovementEvent.seq
      setCount((c) => c + 1)
    }
  }, [latestMovementEvent])

  useEffect(() => {
    if (latestGuardRequestEvent === null) return
    if (baselineReqSeq.current === null) {
      baselineReqSeq.current = latestGuardRequestEvent.seq
      return
    }
    if (latestGuardRequestEvent.seq > baselineReqSeq.current) {
      baselineReqSeq.current = latestGuardRequestEvent.seq
      setCount((c) => c + 1)
    }
  }, [latestGuardRequestEvent])

  const reset = useCallback(() => setCount(0), [])
  return { count, reset }
}
