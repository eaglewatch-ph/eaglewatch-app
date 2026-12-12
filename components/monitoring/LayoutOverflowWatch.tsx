'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { reportIfCovered, reportLayoutOverflow } from '@/lib/monitoring/layout-overflow'

/** Streamed cards keep changing the layout for a while after first paint;
 *  scanning before they land would miss them. */
const SETTLE_MS = 4000

/** `/a/b` is under `/a` and equals `/a`, but `/ab` is not under `/a`. */
function isUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')
}

/**
 * Reports (never fixes) anything wider than the window, and anything layered
 * over the supervisors-portal notification bell — see
 * lib/monitoring/layout-overflow.ts for why. Renders nothing.
 *
 * `skipPrefixes` hands a sub-tree to a more specific watch. The portal layout
 * nests INSIDE the dashboard layout, so on /dashboard/supervisors-portal/*
 * both are mounted; the dashboard one skips that prefix so each page load is
 * scanned (and filed) once, under the more specific surface tag.
 */
export default function LayoutOverflowWatch({
  surface,
  skipPrefixes = [],
}: {
  surface: string
  skipPrefixes?: string[]
}) {
  const pathname = usePathname()
  // A stable primitive, so a fresh array literal each render doesn't re-run the effect.
  const skipKey = skipPrefixes.join('\n')
  useEffect(() => {
    if (skipKey && skipKey.split('\n').some((p) => isUnder(pathname, p))) return
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    let idleId: number | undefined
    const scan = () => {
      // A background tab measures a collapsed layout (a 287 px page in a 0 px viewport): nothing to report, and the next visit scans again.
      if (document.hidden) return
      reportLayoutOverflow(surface)
      // Only exists in the supervisors portal; null anywhere else is a no-op.
      reportIfCovered(document.querySelector('[data-portal-bell]'), 'notification-bell', surface)
    }
    const timer = window.setTimeout(() => {
      if (typeof w.requestIdleCallback === 'function') {
        idleId = w.requestIdleCallback(scan, { timeout: 4000 })
      } else {
        scan()
      }
    }, SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
      if (idleId !== undefined) w.cancelIdleCallback?.(idleId)
    }
  }, [pathname, surface, skipKey])
  return null
}
