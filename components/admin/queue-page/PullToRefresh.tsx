// components/admin/queue-page/PullToRefresh.tsx
//
// Touch-only pull-to-refresh wrapper. Tracks the active touch delta and
// fires onRefresh() when the user releases past the threshold. Uses
// router.refresh() in the parent to re-fetch RSC data — this component
// is presentation-only.
//
// Native event listeners (not React's synthetic touch handlers) so we
// can attach with { passive: false } and call preventDefault() during a
// downward pull. Without that, mobile Safari/Chrome fire their own
// native pull-to-refresh chrome concurrently. setDelta is throttled to
// one animation frame to keep the gesture smooth on lower-end phones
// (see CLAUDE.md "Always optimize loading times" — phones can't afford
// 16+ renders per gesture).

'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'

type Props = {
  onRefresh: () => Promise<void> | void
  threshold?: number              // px past which release triggers refresh
  children: ReactNode
}

export default function PullToRefresh({ onRefresh, threshold = 64, children }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const startYRef = useRef<number | null>(null)
  const pendingDeltaRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const busyRef = useRef(false)
  const [delta, setDelta] = useState(0)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    function onTouchStart(e: TouchEvent) {
      if (window.scrollY > 0) return
      startYRef.current = e.touches[0].clientY
    }

    function onTouchMove(e: TouchEvent) {
      if (startYRef.current == null) return
      const d = e.touches[0].clientY - startYRef.current
      if (d <= 0) return
      // Suppress the browser's native pull-to-refresh chrome.
      e.preventDefault()
      pendingDeltaRef.current = Math.min(d, threshold * 1.5)
      if (rafRef.current != null) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        if (pendingDeltaRef.current != null) setDelta(pendingDeltaRef.current)
      })
    }

    async function onTouchEnd() {
      if (startYRef.current == null) return
      const finalDelta = pendingDeltaRef.current ?? 0
      const triggered = finalDelta >= threshold
      startYRef.current = null
      pendingDeltaRef.current = null
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      setDelta(0)
      if (triggered && !busyRef.current) {
        busyRef.current = true
        setBusy(true)
        try { await onRefresh() } finally {
          busyRef.current = false
          setBusy(false)
        }
      }
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    el.addEventListener('touchend', onTouchEnd, { passive: true })
    el.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchEnd)
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    }
  }, [onRefresh, threshold])

  return (
    <div ref={containerRef}>
      {delta > 0 && (
        <div
          className="flex items-center justify-center text-xs text-gray-500"
          style={{ height: delta, transition: busy ? 'height 200ms' : undefined }}
        >
          {busy ? 'Refreshing…' : delta >= threshold ? 'Release to refresh' : 'Pull to refresh'}
        </div>
      )}
      {children}
    </div>
  )
}
